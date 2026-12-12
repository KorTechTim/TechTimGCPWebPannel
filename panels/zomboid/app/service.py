from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path, PurePosixPath
from threading import Event, Lock, Thread
import json
import os
import re
import shutil
import sqlite3
import stat
import tempfile
import time
import zipfile

import docker
from docker.errors import APIError, DockerException, NotFound

from .config import (BUILD_42_SERVER_INI_DEFAULTS, INI_FIELDS, PANEL_VERSION, SERVER_PROFILE,
                     STEAM_APP_ID, BackupSchedule, DiscordConfig, SandboxConfig,
                     ServerConfig, RestartSchedule, Settings, ini_values,
                     migrate_sandbox_payload, sandbox_values)
from .discord_webhook import (build_webhook_payload, execute_webhook,
                              masked_webhook_url, normalize_webhook_url)
from .server_ini_ko import SERVER_INI_KO_COMMENTS
from .storage import read_json, write_json

KST = timezone(timedelta(hours=9), name="KST")
DISCORD_EVENT_SETTINGS = {
    "server_start": "notify_server_start",
    "server_stop": "notify_server_stop",
    "server_restart": "notify_server_restart",
    "backup": "notify_backup",
    "error": "notify_errors",
}
DISCORD_EVENT_COLORS = {
    "server_start": 0x4F8B65,
    "server_stop": 0x96564C,
    "server_restart": 0xC58C3F,
    "backup": 0x4B8495,
    "error": 0xB7463F,
    "test": 0x5865F2,
}
DISCORD_OPERATION_EVENTS = {
    "서버 시작": ("server_start", "Project Zomboid 서버 시작", "게임 서버가 정상적으로 시작되었습니다."),
    "서버 중지": ("server_stop", "Project Zomboid 서버 중지", "게임 서버가 정상적으로 중지되었습니다."),
    "서버 재시작": ("server_restart", "Project Zomboid 서버 재시작", "게임 서버가 정상적으로 재시작되었습니다."),
    "예약 재시작": ("server_restart", "예약 재시작 완료", "예약된 게임 서버 재시작을 완료했습니다."),
    "예약 백업": ("backup", "예약 백업 완료", "예약된 세이브와 설정 파일 백업을 생성했습니다."),
    "수동 백업": ("backup", "서버 백업 완료", "세이브와 설정 파일 백업을 생성했습니다."),
    "백업 복원": ("backup", "서버 백업 복원 완료", "선택한 백업을 서버에 복원했습니다."),
}
INSTALL_MAX_RETRIES = 3
INSTALL_RETRY_DELAY_SECONDS = 5
ANSI_ESCAPE_PATTERN = re.compile(r"(?:\x1b\[|\x9b|\[)[0-?]*[ -/]*[@-~]")
MIGRATION_SCHEMA = "techtim-zomboid-migration"
MIGRATION_VERSION = 1


class BusyError(RuntimeError):
    pass


class PanelService:
    def __init__(self, settings: Settings, docker_factory=None):
        self.settings = settings
        self.docker_factory = docker_factory or (lambda: docker.from_env(timeout=60))
        self.data = settings.data_dir
        self.server = self.data / "server"
        self.zomboid = self.data / "Zomboid"
        self.server_config_dir = self.zomboid / "Server"
        self.saves = self.zomboid / "Saves" / "Multiplayer" / SERVER_PROFILE
        self.database = self.zomboid / "db"
        self.backups = self.data / "backups"
        self.exports = self.data / "exports"
        self.logs_dir = self.data / "logs"
        self.config_path = self.data / "config.json"
        self.sandbox_path = self.data / "sandbox.json"
        self.schedule_path = self.data / "restart-schedule.json"
        self.backup_schedule_path = self.data / "backup-schedule.json"
        self.discord_path = self.data / "discord-config.json"
        self.operation_path = self.data / "operation.json"
        self.update_status_path = self.data / "panel-update-status.json"
        self.lock = Lock()
        self.busy = False
        self.scheduler = None
        self.maintenance = None
        self.stop_event = Event()
        self._network_sample = None
        for path in (self.server, self.server_config_dir, self.saves, self.database,
                     self.backups, self.exports, self.logs_dir):
            path.mkdir(parents=True, exist_ok=True)
        if not self.config_path.exists():
            write_json(self.config_path, ServerConfig().model_dump())
        if not self.sandbox_path.exists():
            write_json(self.sandbox_path, SandboxConfig().model_dump())
        if not self.schedule_path.exists():
            write_json(self.schedule_path, RestartSchedule().model_dump())
        if not self.backup_schedule_path.exists():
            config = self.config()
            write_json(self.backup_schedule_path, BackupSchedule(
                retention_count=config.backup_retention_count,
                retention_days=config.backup_retention_days,
            ).model_dump())
        if not self.discord_path.exists():
            write_json(self.discord_path, DiscordConfig().model_dump())
        self.render_game_files()

    def _client(self):
        return self.docker_factory()

    @contextmanager
    def client(self):
        client = self._client()
        try:
            yield client
        finally:
            close = getattr(client, "close", None)
            if callable(close):
                close()

    def reserve(self, name):
        with self.lock:
            if self.busy:
                raise BusyError("다른 작업이 진행 중입니다.")
            self.busy = True
        self._operation("running", name, "작업을 시작했습니다.")
        return object()

    def run_reserved(self, _handle, name, action):
        try:
            action()
            self._operation("completed", name, "작업을 완료했습니다.")
            self._notify_completed_operation(name)
        except Exception as error:
            self._log("control", f"[{name}] 실패: {error}")
            self._operation("failed", name, str(error))
            self.notify_discord_event("error", f"{name} 실패", str(error))
        finally:
            with self.lock:
                self.busy = False

    @contextmanager
    def operation(self, name):
        handle = self.reserve(name)
        try:
            yield
            self._operation("completed", name, "작업을 완료했습니다.")
            self._notify_completed_operation(name)
        except Exception as error:
            self._operation("failed", name, str(error))
            self.notify_discord_event("error", f"{name} 실패", str(error))
            raise
        finally:
            del handle
            with self.lock:
                self.busy = False

    def _operation(self, status, name, message):
        write_json(self.operation_path, {"status": status, "name": name, "message": message,
                                        "updated_at": datetime.now(KST).isoformat(timespec="seconds")})

    def _log(self, kind, message):
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        timestamp = datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S")
        message = self._sanitize_log_text(message).rstrip()
        if not message:
            return
        with (self.logs_dir / f"{kind}.log").open("a", encoding="utf-8") as handle:
            handle.write(f"[{timestamp}] {message}\n")

    @staticmethod
    def _sanitize_log_text(value):
        return ANSI_ESCAPE_PATTERN.sub("", str(value or ""))

    @staticmethod
    def _log_line_timestamp(line):
        docker_timestamp = re.match(r"^(\d{4}-\d{2}-\d{2}T\S+)", line)
        if docker_timestamp:
            try:
                return datetime.fromisoformat(docker_timestamp.group(1).replace("Z", "+00:00")).timestamp()
            except ValueError:
                pass
        panel_timestamp = re.match(r"^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\]", line)
        if panel_timestamp:
            try:
                return datetime.strptime(panel_timestamp.group(1), "%Y-%m-%d %H:%M:%S").replace(tzinfo=KST).timestamp()
            except ValueError:
                pass
        return None

    def logs(self, kind="server", tail=600):
        if kind == "all":
            records = []
            sequence = 0
            for log_kind, label in (("server", "서버"), ("install", "설치"), ("control", "작업")):
                previous_timestamp = None
                for line in self.logs(log_kind, tail=tail).splitlines():
                    if not line or line == "아직 기록된 로그가 없습니다.":
                        continue
                    timestamp = self._log_line_timestamp(line)
                    if timestamp is not None:
                        previous_timestamp = timestamp
                    records.append((previous_timestamp if previous_timestamp is not None else float("-inf"), sequence,
                                    f"[{label}] {line}"))
                    sequence += 1
            if not records:
                return "아직 기록된 로그가 없습니다."
            records.sort(key=lambda record: (record[0], record[1]))
            return "\n".join(record[2] for record in records) + "\n"
        if kind == "server":
            try:
                with self.client() as client:
                    container = client.containers.get(self.settings.server_container)
                    output = container.logs(tail=tail, timestamps=True).decode(errors="replace")
                    return self._sanitize_log_text(output)
            except (NotFound, DockerException):
                pass
        path = self.logs_dir / f"{kind}.log"
        if not path.exists():
            return "아직 기록된 로그가 없습니다."
        output = "".join(path.read_text(encoding="utf-8", errors="replace").splitlines(True)[-tail:])
        return self._sanitize_log_text(output)

    def _redact_support_text(self, value):
        text = str(value or "")
        config = self.config()
        for secret in (config.password, config.admin_password, config.rcon_password):
            if secret:
                text = text.replace(secret, "[REDACTED]")
        return re.sub(
            r"(?i)((?:password|passwd|token|secret|authorization)\s*[:=]\s*)([^\s,;]+)",
            r"\1[REDACTED]",
            text,
        )

    def support_log_report(self):
        status = self.status()
        diagnostic = {
            "generated_at": datetime.now(KST).isoformat(timespec="seconds"),
            "panel_version": PANEL_VERSION,
            "steam_app_id": STEAM_APP_ID,
            "runtime_image": self.settings.runtime_image,
            "server_container": self.settings.server_container,
            "profile": SERVER_PROFILE,
            "server_status": status["server"],
            "engine": status["engine"],
            "operation": status["operation"],
            "resources": self.resources(),
        }
        sections = [
            "TechTim Project Zomboid Support Log",
            "This report removes configured passwords and common secret fields.",
            "",
            "===== DIAGNOSTICS =====",
            json.dumps(diagnostic, ensure_ascii=False, indent=2, default=str),
        ]
        for kind, title in (("server", "SERVER LOG"), ("install", "INSTALL LOG"), ("control", "CONTROL LOG")):
            sections.extend(("", f"===== {title} =====", self.logs(kind, tail=5000).rstrip()))
        return self._redact_support_text("\n".join(sections).rstrip() + "\n")

    def console_command(self, command):
        command = str(command or "").strip()
        if command.startswith("/"):
            command = command[1:].lstrip()
        if not command or len(command) > 512 or any(ord(char) < 32 for char in command):
            raise ValueError("관리 명령어를 확인해주세요.")
        verb = command.split(None, 1)[0].lower()
        if verb in {"quit", "exit", "shutdown"}:
            raise ValueError("서버 종료는 서버 제어 메뉴를 이용해주세요.")
        try:
            with self.client() as client:
                container = client.containers.get(self.settings.server_container)
                container.reload()
                if container.status not in {"running", "restarting"}:
                    raise BusyError("서버가 실행 중일 때만 관리 명령을 보낼 수 있습니다.")
                result = container.exec_run(
                    ["/usr/bin/timeout", "5s", "/bin/bash", "-c",
                     'printf "%s\\n" "$PZ_COMMAND" > /tmp/zomboid-console'],
                    user="zomboid", environment={"PZ_COMMAND": command},
                )
        except NotFound as error:
            raise BusyError("서버가 실행 중일 때만 관리 명령을 보낼 수 있습니다.") from error
        if int(result.exit_code) != 0:
            detail = result.output.decode(errors="replace").strip() if result.output else ""
            raise RuntimeError(detail or "서버 콘솔에 명령을 전달하지 못했습니다.")
        self._log("control", f"[관리 터미널] {verb} 명령 전송")
        return {"status": "ok", "message": "관리 명령을 서버에 전송했습니다.", "command": command}

    def _stored_config(self):
        return ServerConfig.model_validate(read_json(self.config_path, {}))

    @property
    def ini_path(self):
        return self.server_config_dir / f"{SERVER_PROFILE}.ini"

    def config(self):
        stored = self._stored_config()
        if not self.ini_path.exists():
            return stored
        updates = {"workshop_items": [], "mod_ids": [], "map_order": ["Muldraugh, KY"]}
        for line in self.ini_path.read_text(encoding="utf-8-sig").splitlines():
            key, sep, raw = line.partition("=")
            field = INI_FIELDS.get(key.strip())
            if not sep or not field:
                continue
            old = getattr(stored, field)
            if isinstance(old, list):
                value = [v.strip() for v in raw.split(";") if v.strip()]
            elif isinstance(old, bool):
                if raw.strip().lower() not in {"true", "false"}:
                    continue
                value = raw.strip().lower() == "true"
            elif isinstance(old, int):
                try:
                    value = int(raw.strip())
                except ValueError:
                    continue
            else:
                value = raw
            updates[field] = value
        # The INI has two independent lists, not a workshop-to-mod mapping.
        if any(updates.get(k, getattr(stored, k)) != getattr(stored, k)
               for k in ("workshop_items", "mod_ids")):
            updates["workshop_mod_pairs"] = []
        return stored.model_copy(update=updates)

    def sandbox_config(self):
        return SandboxConfig.model_validate(migrate_sandbox_payload(read_json(self.sandbox_path, {})))

    def schedule(self):
        return RestartSchedule.model_validate(read_json(self.schedule_path, {}))

    def backup_schedule(self):
        return BackupSchedule.model_validate(read_json(self.backup_schedule_path, {}))

    def discord_config(self):
        stored = read_json(self.discord_path, {})
        defaults = DiscordConfig().model_dump()
        values = {key: stored.get(key, default) for key, default in defaults.items()}
        webhook_url = str(values.get("webhook_url") or "").strip()
        if webhook_url:
            try:
                webhook_url = normalize_webhook_url(webhook_url)
            except ValueError:
                webhook_url = ""
        values["webhook_url"] = webhook_url
        return DiscordConfig.model_validate(values)

    def public_discord_config(self):
        config = self.discord_config()
        data = config.model_dump(exclude={"webhook_url"})
        data["webhook_configured"] = bool(config.webhook_url)
        data["webhook_hint"] = masked_webhook_url(config.webhook_url)
        return data

    def save_discord_config(self, payload):
        config = DiscordConfig.model_validate(payload)
        write_json(self.discord_path, config.model_dump())
        try:
            os.chmod(self.discord_path, 0o600)
        except OSError:
            pass
        return self.public_discord_config()

    def public_config(self):
        data = self.config().model_dump()
        for key in ("password", "admin_password", "rcon_password"):
            data[key] = "" if not data[key] else "********"
        return data

    def save_config(self, payload):
        self.require_stopped()
        changes = dict(payload)
        expected = changes.pop("_expected", {})
        current = self.config()
        live = current.model_dump()
        if not isinstance(expected, dict) or any(live.get(k) != v for k, v in expected.items()):
            raise BusyError("설정 파일이 변경됐습니다. 화면을 다시 열어 확인한 뒤 저장해주세요.")
        for key in ("password", "admin_password", "rcon_password"):
            if changes.get(key) in (None, "", "********"):
                changes.pop(key, None)
        if not changes:
            return self.public_config()
        stored = self._stored_config().model_dump()
        mod_fields = {"workshop_items", "mod_ids"}
        if mod_fields.intersection(changes):
            stored.update({key: live[key] for key in mod_fields})
            stored["workshop_mod_pairs"] = []
        ports = {"default_port", "udp_port", "rcon_port"}
        if ports.intersection(changes):
            stored.update({key: live[key] for key in ports})
        config = ServerConfig.model_validate({**stored, **changes})
        touched = set(changes)
        if changes.get("workshop_mod_pairs"):
            touched.update(mod_fields)
        values = ini_values(config)
        edits = {key: values[key] for key, field in INI_FIELDS.items() if field in touched}
        if edits:
            self._merge_key_value_file(self.ini_path, edits)
        write_json(self.config_path, config.model_dump())
        return self.public_config()

    def save_sandbox(self, payload):
        self.require_stopped()
        config = SandboxConfig.model_validate(payload)
        write_json(self.sandbox_path, config.model_dump())
        self.render_game_files()
        return config.model_dump()

    def save_schedule(self, payload):
        schedule = RestartSchedule.model_validate(payload)
        write_json(self.schedule_path, schedule.model_dump())
        return schedule.model_dump()

    def save_backup_schedule(self, payload):
        schedule = BackupSchedule.model_validate(payload)
        write_json(self.backup_schedule_path, schedule.model_dump())
        config = self._stored_config().model_copy(update={
            "backup_retention_count": schedule.retention_count,
            "backup_retention_days": schedule.retention_days,
        })
        write_json(self.config_path, config.model_dump())
        self._prune_backups()
        return schedule.model_dump()

    def discord_event_fields(self, extra_fields=None):
        return [
            {"name": "서버", "value": self.config().server_name, "inline": True},
            {"name": "프로필", "value": SERVER_PROFILE, "inline": True},
            {"name": "발생 시각", "value": datetime.now(KST).strftime("%Y-%m-%d %H:%M:%S KST"), "inline": True},
            *(extra_fields or []),
        ]

    def deliver_discord_event(self, event, title, message, fields=None):
        config = self.discord_config()
        if not config.webhook_url:
            raise ValueError("테스트할 Discord 웹훅 URL을 먼저 저장해주세요.")
        payload = build_webhook_payload(
            username=config.username,
            title=title,
            description=message,
            color=DISCORD_EVENT_COLORS.get(event, DISCORD_EVENT_COLORS["test"]),
            fields=self.discord_event_fields(fields),
        )
        execute_webhook(config.webhook_url, payload)

    def notify_discord_event(self, event, title, message, fields=None):
        config = self.discord_config()
        setting = DISCORD_EVENT_SETTINGS.get(event)
        if not config.enabled or not config.webhook_url or (setting and not getattr(config, setting, False)):
            return

        def send():
            try:
                self.deliver_discord_event(event, title, message, fields)
            except Exception as error:
                self._log("control", f"Discord 알림 전송 실패: {error}")

        Thread(target=send, daemon=True, name=f"zomboid-discord-{event}").start()

    def _notify_completed_operation(self, name):
        event = DISCORD_OPERATION_EVENTS.get(name)
        if event:
            self.notify_discord_event(*event)

    def render_game_files(self):
        self.server_config_dir.mkdir(parents=True, exist_ok=True)
        ini = self.server_config_dir / f"{SERVER_PROFILE}.ini"
        original_ini = ini.read_text(encoding="utf-8") if ini.exists() else None
        config = self._stored_config()
        defaults = BUILD_42_SERVER_INI_DEFAULTS if config.branch == "public" else {}
        seed = config if original_ini is None else ServerConfig()
        self._merge_key_value_file(ini, {**defaults, **ini_values(seed)}, overwrite=False)
        if self._add_korean_server_ini_comments(ini) and original_ini is not None:
            backup = ini.with_name(f"{ini.name}.pre-korean-comments.bak")
            if not backup.exists():
                self._atomic_text(backup, original_ini)
        sandbox = self.server_config_dir / f"{SERVER_PROFILE}_SandboxVars.lua"
        existing = sandbox.read_text(encoding="utf-8", errors="replace") if sandbox.exists() else "SandboxVars = {\n    VERSION = 6,\n}\n"
        original_sandbox = existing
        if re.match(r"^\s*return\s*\{", existing):
            existing = re.sub(r"^\s*return\s*\{", "SandboxVars = {", existing, count=1)
        if not re.search(r"(?m)^\s*SandboxVars\s*=\s*\{", existing):
            existing = "SandboxVars = {\n    VERSION = 6,\n}\n"
        existing = re.sub(r"(?m)^(\s*VERSION\s*=\s*)\d+(,?)", r"\g<1>6\g<2>", existing, count=1)
        existing, migrated_values = self._migrate_legacy_sandbox_values(existing)
        for key, value in sandbox_values(self.sandbox_config()).items():
            existing = self._merge_sandbox_value(existing, key, value)
        if migrated_values:
            backup = sandbox.with_name(f"{sandbox.name}.legacy-flat.bak")
            if not backup.exists():
                self._atomic_text(backup, original_sandbox)
        self._atomic_text(sandbox, existing)
        if migrated_values:
            self._log("control", f"구형 샌드박스 설정 {migrated_values}개를 백업 후 Build 42 형식으로 자동 복구했습니다.")
        spawnpoints = self.server_config_dir / f"{SERVER_PROFILE}_spawnpoints.lua"
        spawnregions = self.server_config_dir / f"{SERVER_PROFILE}_spawnregions.lua"
        if not spawnpoints.exists():
            self._atomic_text(spawnpoints, "function SpawnPoints()\n    return {}\nend\n")
        if not spawnregions.exists():
            self._atomic_text(spawnregions,
                "function SpawnRegions()\n    return { { name = 'Muldraugh, KY', file = 'media/maps/Muldraugh, KY/spawnpoints.lua' } }\nend\n")

    @classmethod
    def _migrate_legacy_sandbox_values(cls, content):
        aliases = {
            "ZombieLore.DragDown": "ZombieLore.ZombiesDragDown",
            "ZombieLore.FenceLunge": "ZombieLore.ZombiesFenceLunge",
        }
        pattern = re.compile(
            r"^    (?P<table>[A-Za-z_][A-Za-z0-9_]*)\."
            r"(?P<key>[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?P<value>.+?)\s*,?\s*$"
        )
        kept_lines = []
        legacy_values = []
        for line in content.splitlines(keepends=True):
            match = pattern.fullmatch(line.rstrip("\r\n"))
            if not match:
                kept_lines.append(line)
                continue
            key = f"{match.group('table')}.{match.group('key')}"
            legacy_values.append((aliases.get(key, key), match.group("value")))
        migrated = "".join(kept_lines)
        for key, value in legacy_values:
            migrated = cls._merge_sandbox_value(migrated, key, value)
        return migrated, len(legacy_values)

    @staticmethod
    def _merge_sandbox_value(content, dotted_key, value):
        parts = dotted_key.split(".", 1)
        if len(parts) == 1:
            key = parts[0]
            pattern = rf"(?m)^(    {re.escape(key)}\s*=\s*).*$"
            if re.search(pattern, content):
                return re.sub(pattern, lambda match: f"{match.group(1)}{value},", content, count=1)
            closing = content.rfind("\n}")
            if closing < 0:
                raise ValueError("샌드박스 설정 파일의 끝을 찾지 못했습니다.")
            return content[:closing] + f"\n    {key} = {value}," + content[closing:]

        table, key = parts
        block_pattern = rf"(?ms)^(    {re.escape(table)}\s*=\s*\{{\n)(.*?)(^    \}},?)"
        block = re.search(block_pattern, content)
        if block:
            body = block.group(2)
            value_pattern = rf"(?m)^(        {re.escape(key)}\s*=\s*).*$"
            if re.search(value_pattern, body):
                body = re.sub(value_pattern, lambda match: f"{match.group(1)}{value},", body, count=1)
            else:
                body += f"        {key} = {value},\n"
            return content[:block.start(2)] + body + content[block.end(2):]

        closing = content.rfind("\n}")
        if closing < 0:
            raise ValueError("샌드박스 설정 파일의 끝을 찾지 못했습니다.")
        table_text = f"\n    {table} = {{\n        {key} = {value},\n    }},"
        return content[:closing] + table_text + content[closing:]

    def _merge_key_value_file(self, path, values, overwrite=True):
        original = path.read_text(encoding="utf-8") if path.exists() else ""
        bom = "\ufeff" if original.startswith("\ufeff") else ""
        lines = original.removeprefix(bom).splitlines()
        pending = dict(values)
        output = []
        for line in lines:
            if "=" not in line or line.lstrip().startswith(("#", ";")):
                output.append(line)
                continue
            key = line.split("=", 1)[0].strip()
            if key in values:
                pending.pop(key, None)
                value = values[key]
                output.append(f"{key}={value}" if overwrite else line)
            else:
                output.append(line)
        output.extend(f"{key}={value}" for key, value in pending.items())
        content = bom + "\n".join(output) + "\n"
        if content != original:
            self._atomic_text(path, content)

    def _add_korean_server_ini_comments(self, path):
        marker = "# [한국어] "
        original = path.read_text(encoding="utf-8", errors="replace")
        lines = [line for line in original.splitlines() if not line.startswith(marker)]
        output = []
        for line in lines:
            key = ""
            if "=" in line and not line.lstrip().startswith(("#", ";")):
                key = line.split("=", 1)[0].strip()
            description = SERVER_INI_KO_COMMENTS.get(key)
            if description:
                if output and output[-1] and "=" in output[-1] and not output[-1].lstrip().startswith(("#", ";")):
                    output.append("")
                output.append(f"{marker}{description}")
            output.append(line)
        localized = "\n".join(output).rstrip() + "\n"
        if localized == original:
            return False
        self._atomic_text(path, localized)
        return True

    @staticmethod
    def _atomic_text(path, content):
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_text(content, encoding="utf-8")
        temporary.replace(path)

    def engine(self):
        executable = self.server / "start-server.sh"
        manifest = self.server / "steamapps" / f"appmanifest_{STEAM_APP_ID}.acf"
        build_id = "-"
        if manifest.exists():
            match = re.search(r'"buildid"\s+"([0-9]+)"', manifest.read_text(errors="ignore"))
            if match:
                build_id = match.group(1)
        return {"installed": executable.exists(), "build_id": build_id, "branch": self.config().branch}

    def container_status(self):
        try:
            with self.client() as client:
                container = client.containers.get(self.settings.server_container)
                container.reload()
                return container.status
        except NotFound:
            return "missing"
        except DockerException:
            return "unavailable"

    def is_running(self):
        return self.container_status() in {"running", "restarting"}

    def require_stopped(self):
        if self.is_running():
            raise BusyError("서버를 먼저 중지해주세요.")

    def _mounts(self):
        return {
            str(self.settings.host_data_dir / "server"): {"bind": "/server", "mode": "rw"},
            str(self.settings.host_data_dir / "Zomboid"): {"bind": "/home/zomboid/Zomboid", "mode": "rw"},
        }

    def _pull_runtime(self, client):
        if self.settings.pull_runtime:
            self._log("install", f"런타임 이미지 확인: {self.settings.runtime_image}")
            client.images.pull(self.settings.runtime_image)

    def install(self):
        self.require_stopped()
        config = self.config()
        if config.backup_before_update and self.saves.exists() and any(self.saves.iterdir()):
            self.create_backup("update")
        with self.client() as client:
            self._pull_runtime(client)
            for attempt in range(INSTALL_MAX_RETRIES + 1):
                container = None
                try:
                    try:
                        old = client.containers.get(f"{self.settings.server_container}-installer")
                        old.remove(force=True)
                    except NotFound:
                        pass
                    self._log("install", f"SteamCMD 설치 시도 {attempt + 1}/{INSTALL_MAX_RETRIES + 1}")
                    container = client.containers.run(
                        self.settings.runtime_image, command=["install", config.branch],
                        name=f"{self.settings.server_container}-installer", detach=True,
                        volumes=self._mounts(), environment={"STEAM_APP_ID": STEAM_APP_ID},
                        cap_drop=["ALL"], cap_add=["CHOWN", "DAC_OVERRIDE", "SETGID", "SETUID"],
                        security_opt=["no-new-privileges:true"],
                    )
                    for line in container.logs(stream=True, follow=True):
                        self._log("install", line.decode(errors="replace"))
                    result = container.wait(timeout=self.settings.install_timeout)
                    if int(result.get("StatusCode", 1)) != 0:
                        raise RuntimeError("SteamCMD 설치 또는 검증에 실패했습니다.")
                    if not self.engine()["installed"]:
                        raise RuntimeError("설치 후 start-server.sh를 찾지 못했습니다.")
                    break
                except Exception as error:
                    if attempt >= INSTALL_MAX_RETRIES:
                        raise RuntimeError(
                            f"SteamCMD 설치가 총 {INSTALL_MAX_RETRIES + 1}회 시도 후에도 실패했습니다. "
                            "설치 로그를 확인해주세요."
                        ) from error
                    delay = INSTALL_RETRY_DELAY_SECONDS * (2 ** attempt)
                    self._log(
                        "install",
                        f"설치 실패: {error} {delay}초 후 재시도합니다. "
                        f"(재시도 {attempt + 1}/{INSTALL_MAX_RETRIES})",
                    )
                    time.sleep(delay)
                finally:
                    if container is not None:
                        try:
                            container.remove(force=True)
                        except APIError:
                            pass
        self.render_game_files()

    def start(self):
        config = self.validate_start_requirements()
        if config.backup_before_start and self.saves.exists() and any(self.saves.iterdir()):
            self.create_backup("start")
        self.render_game_files()
        with self.client() as client:
            self._pull_runtime(client)
            try:
                old = client.containers.get(self.settings.server_container)
                old.reload()
                if old.status == "running":
                    raise BusyError("서버가 이미 실행 중입니다.")
                old.remove(force=True)
            except NotFound:
                pass
            client.containers.run(
                self.settings.runtime_image,
                command=["serve", str(config.memory_gb), config.admin_password],
                name=self.settings.server_container, detach=True, network_mode="host",
                volumes=self._mounts(), environment={"SERVER_PROFILE": SERVER_PROFILE},
                restart_policy={"Name": "unless-stopped"},
                cap_drop=["ALL"], cap_add=["CHOWN", "DAC_OVERRIDE", "SETGID", "SETUID"],
                security_opt=["no-new-privileges:true"],
                labels={"com.techtim.game": "zomboid", "com.techtim.managed": "true"},
            )
        self._log("control", "서버 시작 요청 완료")

    def validate_start_requirements(self):
        if not self.engine()["installed"]:
            raise RuntimeError("먼저 엔진을 설치해주세요.")
        config = self.config()
        if not config.admin_password:
            raise ValueError("최초 관리자 비밀번호를 먼저 저장해주세요.")
        return config

    def stop(self):
        with self.client() as client:
            try:
                container = client.containers.get(self.settings.server_container)
            except NotFound:
                return
            container.stop(timeout=self.settings.stop_timeout)
        self._log("control", "서버 정상 종료 완료")

    def restart(self):
        self.stop()
        self.start()

    def status(self):
        operation = read_json(self.operation_path, {"status": "idle", "name": "대기", "message": "작업 대기 중"})
        return {"panel_version": PANEL_VERSION, "server": self.container_status(), "engine": self.engine(),
                "operation": operation, "busy": self.busy,
                "config_ready": bool(self.config().admin_password),
                "profile": SERVER_PROFILE, "endpoint_port": self.config().default_port}

    @staticmethod
    def _safe_extract(source, destination, *, allowed_prefixes=None, max_bytes=8 * 1024**3):
        with zipfile.ZipFile(source) as archive:
            entries = archive.infolist()
            total = sum(item.file_size for item in entries)
            if len(entries) > 30000 or total > max_bytes:
                raise ValueError("압축파일의 크기 또는 파일 수가 제한을 초과했습니다.")
            for item in entries:
                pure = PurePosixPath(item.filename)
                if pure.is_absolute() or ".." in pure.parts or "\\" in item.filename:
                    raise ValueError("압축파일에 안전하지 않은 경로가 있습니다.")
                if stat.S_ISLNK(item.external_attr >> 16) or item.flag_bits & 1:
                    raise ValueError("링크 또는 암호화 파일은 가져올 수 없습니다.")
                if allowed_prefixes and pure.parts and pure.parts[0] not in allowed_prefixes:
                    raise ValueError("지원하지 않는 파일이 포함되어 있습니다.")
            archive.extractall(destination)

    def create_migration_archive(self):
        timestamp = datetime.now(KST).strftime("%Y%m%d-%H%M%S")
        destination = self.exports / f"techtim-zomboid-migration-{timestamp}.zip"
        temporary = destination.with_suffix(".partial")
        manifest = {
            "schema": MIGRATION_SCHEMA,
            "schema_version": MIGRATION_VERSION,
            "panel_version": PANEL_VERSION,
            "created_at": datetime.now(KST).isoformat(timespec="seconds"),
            "contents": ["world save", "server settings", "account database", "panel settings", "schedules", "discord settings"],
        }
        panel_files = (
            (self.config_path, "panel/config.json"),
            (self.sandbox_path, "panel/sandbox.json"),
            (self.schedule_path, "panel/restart-schedule.json"),
            (self.backup_schedule_path, "panel/backup-schedule.json"),
            (self.discord_path, "panel/discord-config.json"),
        )
        roots = (
            (self.server_config_dir, "server/Server"),
            (self.saves, f"server/Saves/Multiplayer/{SERVER_PROFILE}"),
            (self.database, "server/db"),
        )
        if self.is_running():
            self.console_command("save")
            time.sleep(2)
        try:
            with zipfile.ZipFile(temporary, "w", zipfile.ZIP_DEFLATED, allowZip64=True, compresslevel=3) as archive:
                archive.writestr("migration-manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
                for source, target in panel_files:
                    if source.is_file():
                        archive.write(source, target)
                for root, prefix in roots:
                    archive.writestr(f"{prefix}/", b"")
                    if not root.exists():
                        continue
                    for source in sorted(root.rglob("*")):
                        if source.is_symlink():
                            raise ValueError("이사 데이터에 심볼릭 링크가 포함되어 있습니다.")
                        if source.is_file():
                            archive.write(source, f"{prefix}/{source.relative_to(root).as_posix()}")
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
        self._log("control", f"이사 내보내기 파일을 생성했습니다: {destination.name}")
        return destination

    def import_migration_archive(self, source):
        self.require_stopped()
        with tempfile.TemporaryDirectory(dir=self.data) as temporary:
            stage = Path(temporary) / "migration"
            stage.mkdir()
            self._safe_extract(source, stage, allowed_prefixes={"migration-manifest.json", "panel", "server"})
            manifest = read_json(stage / "migration-manifest.json", {})
            if manifest.get("schema") != MIGRATION_SCHEMA or manifest.get("schema_version") != MIGRATION_VERSION:
                raise ValueError("TechTim Project Zomboid 이사 파일이 아닙니다.")
            panel_root = stage / "panel"
            server_root = stage / "server"
            required_files = (
                panel_root / "config.json",
                panel_root / "sandbox.json",
                panel_root / "restart-schedule.json",
                panel_root / "backup-schedule.json",
                panel_root / "discord-config.json",
            )
            required_dirs = (
                server_root / "Server",
                server_root / "Saves" / "Multiplayer" / SERVER_PROFILE,
                server_root / "db",
            )
            if not all(path.is_file() and not path.is_symlink() for path in required_files):
                raise ValueError("이사 파일에 필수 패널 설정이 없습니다.")
            if not all(path.is_dir() and not path.is_symlink() for path in required_dirs):
                raise ValueError("이사 파일에 세이브 또는 서버 설정이 없습니다.")
            config = ServerConfig.model_validate(read_json(panel_root / "config.json", {}))
            sandbox = SandboxConfig.model_validate(migrate_sandbox_payload(read_json(panel_root / "sandbox.json", {})))
            schedule = RestartSchedule.model_validate(read_json(panel_root / "restart-schedule.json", {}))
            backup_schedule = BackupSchedule.model_validate(read_json(panel_root / "backup-schedule.json", {}))
            discord = DiscordConfig.model_validate(read_json(panel_root / "discord-config.json", {}))
            self.create_backup("before-migration")
            write_json(self.config_path, config.model_dump())
            write_json(self.sandbox_path, sandbox.model_dump())
            write_json(self.schedule_path, schedule.model_dump())
            write_json(self.backup_schedule_path, backup_schedule.model_dump())
            write_json(self.discord_path, discord.model_dump())
            for staged, target in zip(required_dirs, (self.server_config_dir, self.saves, self.database)):
                if target.exists():
                    shutil.rmtree(target)
                shutil.copytree(staged, target)
            self.render_game_files()
        self._log("control", "새 Google Cloud 계정의 세이브와 설정을 성공적으로 가져왔습니다.")

    def create_backup(self, reason="manual", allow_running=False):
        running = self.is_running()
        if running and not allow_running:
            self.require_stopped()
        if running:
            self.console_command("save")
            time.sleep(2)
        roots = [(self.server_config_dir, "Server"), (self.saves, f"Saves/Multiplayer/{SERVER_PROFILE}"),
                 (self.database, "db")]
        self._prepare_backup_space(roots)
        timestamp = datetime.now(KST).strftime("%Y%m%d-%H%M%S")
        target = self.backups / f"{SERVER_PROFILE}-{reason}-{timestamp}.zip"
        temporary = target.with_suffix(".zip.part")
        try:
            with zipfile.ZipFile(temporary, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
                for root, prefix in roots:
                    if not root.exists():
                        continue
                    for source in root.rglob("*"):
                        if source.is_file() and not source.is_symlink():
                            archive.write(source, f"{prefix}/{source.relative_to(root).as_posix()}")
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
        self._prune_backups()
        return {"name": target.name, "size": target.stat().st_size,
                "created": datetime.fromtimestamp(target.stat().st_mtime, KST).isoformat(timespec="seconds")}

    def backups_list(self):
        results = []
        for path in sorted(self.backups.glob("*.zip"), key=lambda item: item.stat().st_mtime, reverse=True):
            results.append({"name": path.name, "size": path.stat().st_size,
                            "created": datetime.fromtimestamp(path.stat().st_mtime, KST).isoformat(timespec="seconds")})
        return results

    def restore_backup(self, name):
        self.require_stopped()
        source = (self.backups / Path(name).name).resolve()
        if source.parent != self.backups.resolve() or not source.is_file():
            raise FileNotFoundError(name)
        self.create_backup("before-restore")
        with zipfile.ZipFile(source) as archive:
            for member in archive.infolist():
                destination = (self.zomboid / member.filename).resolve()
                if self.zomboid.resolve() not in destination.parents and destination != self.zomboid.resolve():
                    raise ValueError("안전하지 않은 백업 경로입니다.")
            archive.extractall(self.zomboid)

    def _prune_backups(self):
        schedule = self.backup_schedule()
        backups = sorted(self.backups.glob("*.zip"), key=lambda item: item.stat().st_mtime, reverse=True)
        cutoff = time.time() - schedule.retention_days * 86400
        for index, path in enumerate(backups):
            if index >= schedule.retention_count or (index >= self.settings.storage_min_backups and path.stat().st_mtime < cutoff):
                path.unlink(missing_ok=True)

    def _prepare_backup_space(self, roots):
        self._prune_backups()
        source_size = sum(
            source.stat().st_size
            for root, _prefix in roots if root.exists()
            for source in root.rglob("*")
            if source.is_file() and not source.is_symlink()
        )
        usage = shutil.disk_usage(self.data)
        reserve = max(256 * 1024**2, usage.total // 100)
        required = source_size + reserve
        backups = sorted(self.backups.glob("*.zip"), key=lambda item: item.stat().st_mtime)
        while usage.free < required and len(backups) > self.settings.storage_min_backups:
            backups.pop(0).unlink(missing_ok=True)
            usage = shutil.disk_usage(self.data)
        if usage.free < required:
            raise RuntimeError(
                "안전한 백업 생성에 필요한 디스크 여유 공간이 부족합니다. "
                f"최소 {(required + 1024**2 - 1) // 1024**2} MB를 확보해주세요."
            )

    @staticmethod
    def _quote_identifier(value):
        return '"' + str(value).replace('"', '""') + '"'

    def _account_schema(self, connection):
        tables = [row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()]
        tables.sort(key=lambda name: (str(name).casefold() != "whitelist", str(name).casefold()))
        for table in tables:
            quoted = self._quote_identifier(table)
            columns = [row[1] for row in connection.execute(f"PRAGMA table_info({quoted})").fetchall()]
            by_name = {name.casefold(): name for name in columns}
            username = next((by_name[key] for key in ("username", "user", "name") if key in by_name), None)
            if not username:
                continue
            return {"table": table, "username": username,
                    "password": next((by_name[key] for key in ("password", "passwd") if key in by_name), None),
                    "steam_id": next((by_name[key] for key in ("steamid", "steam_id") if key in by_name), None),
                    "owner_id": next((by_name[key] for key in ("ownerid", "owner_id") if key in by_name), None),
                    "display_name": next((by_name[key] for key in ("displayname", "display_name") if key in by_name), None),
                    "last_connection": next((by_name[key] for key in ("lastconnection", "last_connection") if key in by_name), None),
                    "access_level": next((by_name[key] for key in ("accesslevel", "access_level") if key in by_name), None),
                    "whitelisted": next((by_name[key] for key in ("whitelisted", "whitelist") if key in by_name), None),
                    "banned": next((by_name[key] for key in ("banned", "ban") if key in by_name), None)}
        return None

    def player_accounts(self):
        path = self.database / f"{SERVER_PROFILE}.db"
        if not path.exists():
            return {"supported": False, "message": "servertest.db가 아직 생성되지 않았습니다.", "accounts": []}
        connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            schema = self._account_schema(connection)
            if not schema:
                return {"supported": False, "message": "지원 가능한 계정 테이블을 찾지 못했습니다.", "accounts": []}
            selected = [("username", schema["username"]), ("steam_id", schema["steam_id"]),
                        ("display_name", schema["display_name"]), ("last_connection", schema["last_connection"]),
                        ("access_level", schema["access_level"]), ("whitelisted", schema["whitelisted"]),
                        ("banned", schema["banned"])]
            expressions = [f"{self._quote_identifier(column)} AS {alias}" if column else f"NULL AS {alias}"
                           for alias, column in selected]
            table = self._quote_identifier(schema["table"])
            username = self._quote_identifier(schema["username"])
            rows = connection.execute(f"SELECT {', '.join(expressions)} FROM {table} ORDER BY {username} COLLATE NOCASE").fetchall()
            accounts = [{"username": row[0] or "", "steam_id": row[1] or "", "display_name": row[2] or "",
                         "last_connection": row[3] or "", "access_level": str(row[4] or "none").casefold(),
                         "whitelisted": bool(row[5]) if schema["whitelisted"] else True,
                         "banned": bool(row[6]) if row[6] is not None else False,
                         "protected": str(row[0] or "").casefold() == "admin"} for row in rows]
            return {"supported": True, "message": f"{schema['table']} · {len(accounts)}개 계정", "accounts": accounts,
                    "capabilities": {
                        "steam_id": bool(schema["steam_id"]),
                        "access_level": bool(schema["access_level"]),
                        "whitelisted": bool(schema["whitelisted"]),
                        "banned": bool(schema["banned"]),
                        "password_reset": bool(schema["password"]),
                        "steam_reset": bool(schema["steam_id"] or schema["owner_id"]),
                        "account_delete": True,
                    }}
        finally:
            connection.close()

    @staticmethod
    def _validate_player_username(username):
        username = str(username or "").strip()
        if not username or len(username) > 128 or any(ord(char) < 32 for char in username):
            raise ValueError("사용자 이름을 확인해주세요.")
        return username

    @staticmethod
    def _check_database_integrity(connection):
        integrity = connection.execute("PRAGMA integrity_check").fetchone()[0]
        if str(integrity).casefold() != "ok":
            raise RuntimeError(f"DB 무결성 검사 실패: {integrity}")

    def update_player(self, username, field, value):
        self.require_stopped()
        username = self._validate_player_username(username)
        if username.casefold() == "admin":
            raise ValueError("기본 admin 계정은 기본 서버 설정에서 관리해주세요.")
        allowed_access = {"none", "admin", "moderator", "overseer", "gm", "observer"}
        if field == "access_level":
            value = str(value or "none").strip().lower()
            if value not in allowed_access:
                raise ValueError("지원하지 않는 권한입니다.")
        elif field in {"whitelisted", "banned"}:
            value = 1 if bool(value) else 0
        else:
            raise ValueError("지원하지 않는 계정 변경입니다.")
        path = self.database / f"{SERVER_PROFILE}.db"
        if not path.exists():
            raise FileNotFoundError(path)
        self.create_backup("database-safety")
        connection = sqlite3.connect(path)
        try:
            connection.execute("BEGIN IMMEDIATE")
            schema = self._account_schema(connection)
            if not schema or not schema.get(field):
                raise ValueError("현재 DB 스키마는 이 계정 변경을 지원하지 않습니다.")
            table = self._quote_identifier(schema["table"])
            column = self._quote_identifier(schema[field])
            user_column = self._quote_identifier(schema["username"])
            if field == "banned" and value:
                if schema["access_level"]:
                    access_column = self._quote_identifier(schema["access_level"])
                    current = connection.execute(
                        f"SELECT {access_column} FROM {table} WHERE {user_column}=?", (username,)
                    ).fetchone()
                    if current and str(current[0] or "none").casefold() not in {"", "none"}:
                        raise ValueError("운영 권한을 먼저 'none'으로 변경한 뒤 블랙리스트에 등록해주세요.")
            cursor = connection.execute(f"UPDATE {table} SET {column}=? WHERE {user_column}=?", (value, username))
            if cursor.rowcount != 1:
                raise ValueError("변경할 계정을 정확히 한 개 찾지 못했습니다.")
            self._check_database_integrity(connection)
            connection.commit()
            self._log("control", f"계정 변경: {username} / {field}")
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def manage_player(self, username, action):
        self.require_stopped()
        username = self._validate_player_username(username)
        actions = {
            "reset_password": "비밀번호 초기화",
            "reset_steam": "Steam 연결 해제",
            "delete": "계정 삭제",
        }
        if action not in actions:
            raise ValueError("지원하지 않는 계정 관리 작업입니다.")
        if username.casefold() == "admin":
            raise ValueError("기본 admin 계정은 기본 서버 설정에서 관리해주세요.")
        path = self.database / f"{SERVER_PROFILE}.db"
        if not path.exists():
            raise FileNotFoundError(path)
        self.create_backup("database-safety")
        connection = sqlite3.connect(path)
        try:
            connection.execute("BEGIN IMMEDIATE")
            schema = self._account_schema(connection)
            if not schema:
                raise ValueError("지원 가능한 계정 테이블을 찾지 못했습니다.")
            table = self._quote_identifier(schema["table"])
            user_column = self._quote_identifier(schema["username"])
            matches = connection.execute(
                f"SELECT COUNT(*) FROM {table} WHERE {user_column}=?", (username,)
            ).fetchone()[0]
            if matches != 1:
                raise ValueError("관리할 계정을 정확히 한 개 찾지 못했습니다.")
            if action == "reset_password":
                if not schema["password"]:
                    raise ValueError("현재 DB 스키마는 비밀번호 초기화를 지원하지 않습니다.")
                password = self._quote_identifier(schema["password"])
                connection.execute(f"UPDATE {table} SET {password}=NULL WHERE {user_column}=?", (username,))
            elif action == "reset_steam":
                columns = [schema[key] for key in ("steam_id", "owner_id") if schema[key]]
                if not columns:
                    raise ValueError("현재 DB 스키마는 Steam 연결 해제를 지원하지 않습니다.")
                assignments = ", ".join(f"{self._quote_identifier(column)}=NULL" for column in columns)
                connection.execute(f"UPDATE {table} SET {assignments} WHERE {user_column}=?", (username,))
            else:
                connection.execute(f"DELETE FROM {table} WHERE {user_column}=?", (username,))
            self._check_database_integrity(connection)
            connection.commit()
            self._log("control", f"계정 관리: {username} / {actions[action]}")
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @staticmethod
    def _proc_cpu():
        try:
            fields = Path("/host/proc/stat").read_text().splitlines()[0].split()[1:]
            values = [int(value) for value in fields]
            return sum(values), values[3] + (values[4] if len(values) > 4 else 0)
        except (OSError, ValueError, IndexError):
            return None

    @staticmethod
    def _proc_memory():
        try:
            values = {}
            for line in Path("/host/proc/meminfo").read_text().splitlines():
                key, value = line.split(":", 1)
                values[key] = int(value.split()[0]) * 1024
            total = values["MemTotal"]
            available = values.get("MemAvailable", values.get("MemFree", 0))
            return total, total - available
        except (OSError, ValueError, KeyError):
            return None

    @staticmethod
    def _network_bytes():
        try:
            down = up = 0
            for line in Path("/host/proc/net/dev").read_text().splitlines()[2:]:
                name, fields = line.split(":", 1)
                if name.strip() == "lo":
                    continue
                values = fields.split()
                down += int(values[0]); up += int(values[8])
            return down, up
        except (OSError, ValueError, IndexError):
            return None

    def resources(self):
        now = time.monotonic()
        cpu_sample = self._proc_cpu()
        previous = getattr(self, "_cpu_sample", None)
        cpu_percent = None
        if cpu_sample and previous:
            total_delta = cpu_sample[0] - previous[1][0]
            idle_delta = cpu_sample[1] - previous[1][1]
            if total_delta > 0:
                cpu_percent = round(max(0, min(100, 100 * (total_delta - idle_delta) / total_delta)), 1)
        if cpu_sample:
            self._cpu_sample = (now, cpu_sample)
        memory = self._proc_memory()
        usage = shutil.disk_usage(self.data)
        network = self._network_bytes()
        down_rate = up_rate = None
        if network and self._network_sample:
            seconds = max(.1, now - self._network_sample[0])
            down_rate = max(0, (network[0] - self._network_sample[1][0]) / seconds)
            up_rate = max(0, (network[1] - self._network_sample[1][1]) / seconds)
        if network:
            self._network_sample = (now, network)
        return {
            "cpu": {"percent": cpu_percent},
            "memory": {"used": memory[1] if memory else None, "total": memory[0] if memory else None,
                       "percent": round(memory[1] * 100 / memory[0], 1) if memory else None},
            "disk": {"used": usage.used, "total": usage.total, "free": usage.free,
                     "percent": round(usage.used * 100 / usage.total, 1)},
            "network": {"down": down_rate, "up": up_rate},
        }

    def cleanup_storage(self):
        usage = shutil.disk_usage(self.data)
        percent = usage.used * 100 / usage.total
        if percent < self.settings.storage_cleanup_threshold:
            return
        self._log("control", f"디스크 사용률 {percent:.1f}%: 오래된 백업과 Docker 캐시 정리")
        self._prune_backups()
        backups = sorted(self.backups.glob("*.zip"), key=lambda item: item.stat().st_mtime)
        while len(backups) > self.settings.storage_min_backups:
            usage = shutil.disk_usage(self.data)
            if usage.used * 100 / usage.total <= self.settings.storage_cleanup_target:
                break
            backups.pop(0).unlink(missing_ok=True)
        try:
            with self.client() as client:
                client.images.prune(filters={"dangling": True})
                client.containers.prune()
        except APIError as error:
            self._log("control", f"Docker 캐시 정리 건너뜀: {error}")

    def start_scheduler(self):
        if not self.settings.scheduler_enabled or self.scheduler:
            return
        self.scheduler = Thread(target=self._scheduler_loop, name="zomboid-scheduler", daemon=True)
        self.maintenance = Thread(target=self._maintenance_loop, name="zomboid-maintenance", daemon=True)
        self.scheduler.start(); self.maintenance.start()

    def _scheduler_loop(self):
        completed = set()
        while not self.stop_event.wait(20):
            now = datetime.now(KST)
            date = now.strftime("%Y-%m-%d")
            current_time = now.strftime("%H:%M")
            backup_marker = f"{date}|backup|{current_time}"
            backup_schedule = self.backup_schedule()
            if backup_schedule.enabled and current_time in backup_schedule.times and backup_marker not in completed:
                completed.add(backup_marker)
                try:
                    with self.operation("예약 백업"):
                        self.create_backup("scheduled", allow_running=True)
                except Exception as error:
                    self._log("control", f"예약 백업 실패: {error}")
            marker = f"{date}|restart|{current_time}"
            schedule = self.schedule()
            if schedule.enabled and current_time in schedule.times and marker not in completed and self.is_running():
                completed.add(marker)
                try:
                    with self.operation("예약 재시작"):
                        self.restart()
                except (BusyError, Exception) as error:
                    self._log("control", f"예약 재시작 실패: {error}")
            completed = {value for value in completed if value.startswith(date)}

    def _maintenance_loop(self):
        while not self.stop_event.wait(self.settings.storage_cleanup_interval):
            try:
                self.cleanup_storage()
            except Exception as error:
                self._log("control", f"스토리지 점검 실패: {error}")

    def panel_update_status(self):
        status = read_json(self.update_status_path, {})
        if status.get("status") in {"running", "downloading", "preparing", "replacing", "verifying"}:
            return {**status, "available": True, "current_version": PANEL_VERSION}
        try:
            with self.client() as client:
                image = client.images.pull(self.settings.panel_image)
                current = client.containers.get(self.settings.panel_container).image.id
                available = image.id != current
                return {**status, "available": available, "current_version": PANEL_VERSION,
                        "current_image": current.removeprefix("sha256:")[:12],
                        "latest_image": image.id.removeprefix("sha256:")[:12]}
        except DockerException as error:
            return {**status, "available": False, "current_version": PANEL_VERSION, "error": str(error)}

    def _write_panel_update_status(self, status, stage, progress, message, **extra):
        previous = read_json(self.update_status_path, {})
        started_at = previous.get("started_at")
        if status == "downloading" or not started_at:
            started_at = datetime.now(KST).isoformat(timespec="seconds")
        write_json(self.update_status_path, {
            "status": status,
            "stage": stage,
            "progress": progress,
            "message": message,
            "started_at": started_at,
            "updated_at": datetime.now(KST).isoformat(timespec="seconds"),
            **extra,
        })

    def update_panel(self):
        self._write_panel_update_status(
            "downloading", "download", 8, "최신 구동기 이미지를 다운로드하고 있습니다."
        )
        try:
            with self.client() as client:
                image = client.images.pull(self.settings.panel_image)
                image_id = image.id.removeprefix("sha256:")[:12]
                self._write_panel_update_status(
                    "preparing", "prepare", 30, "이미지 다운로드를 완료했습니다. 패널 교체를 준비합니다.",
                    image_id=image_id,
                )
                helper_name = f"{self.settings.panel_container}-updater"
                try:
                    client.containers.get(helper_name).remove(force=True)
                except NotFound:
                    pass
                client.containers.run(
                    image.id, command=["python", "-m", "app.self_update"], name=helper_name, detach=True,
                    environment={"TARGET_CONTAINER": self.settings.panel_container, "TARGET_IMAGE": self.settings.panel_image,
                                 "PROXY_CONTAINER": self.settings.proxy_container},
                    volumes={"/var/run/docker.sock": {"bind": "/var/run/docker.sock", "mode": "rw"},
                             str(self.settings.host_data_dir): {"bind": "/update-data", "mode": "rw"}},
                    remove=True,
                )
        except Exception as error:
            self._write_panel_update_status(
                "failed", "failed", 0, f"업데이트를 시작하지 못했습니다: {error}"
            )
            raise
