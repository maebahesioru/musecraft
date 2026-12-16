#!/usr/bin/env python3
"""Apply musecraft plugin configuration to a Purpur server directory.

Usage: configure-plugins.py <server-dir>
Idempotent. Copies server/plugin-configs/** into <server-dir>/plugins/**
(commands.yml goes to the server root) and edits generated configs.
Run after first boot generated the default configs, then restart.
"""
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SERVER = Path(sys.argv[1]).resolve()
PLUGINS = SERVER / "plugins"
CONFIGS = ROOT / "server" / "plugin-configs"


def sub(path: Path, pattern: str, repl: str) -> None:
    if not path.exists():
        print(f"skip (missing): {path}")
        return
    s = path.read_text(encoding="utf-8", errors="replace")
    s2 = re.sub(pattern, repl, s, flags=re.M)
    if s2 != s:
        path.write_text(s2, encoding="utf-8")
        print(f"edited: {path}")


# 1. Copy committed config overrides.
for src in CONFIGS.rglob("*"):
    if src.is_dir():
        continue
    rel = src.relative_to(CONFIGS)
    dst = SERVER / rel if rel.name == "commands.yml" else PLUGINS / rel
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    print(f"copied: {rel} -> {dst}")

# 2. EssentialsX: MSC economy, starter kit.
ess = PLUGINS / "Essentials" / "config.yml"
sub(ess, r"^starting-balance:.*", "starting-balance: 1000")
sub(ess, r"^currency-symbol:.*", "currency-symbol: 'MSC'")
sub(ess, r"^currency-symbol-suffix:.*", "currency-symbol-suffix: true")
sub(ess, r"^  kit: tools$", "  kit: starter")

# 3. LuckPerms: YAML storage so groups live in the repo.
sub(PLUGINS / "LuckPerms" / "config.yml", r"^storage-method:.*", "storage-method: yaml")

# 4. TAB: sort muse group first.
sub(PLUGINS / "TAB" / "config.yml",
    r"GROUPS:owner,admin,mod,helper,builder,vip,default", "GROUPS:muse,default")

# 5. CombatLog: logout in combat kills, no teleport escape.
cl = PLUGINS / "CombatLog" / "config.yml"
sub(cl, r"^      mode: none.*", "      mode: kill")
sub(cl, r"^      disabled-in-combat: false          # Disable any teleport.*",
    "      disabled-in-combat: true           # Disable any teleport while in combat")

# 6. AuraSkills: no idle action-bar spam (pollutes bot event stream).
sub(PLUGINS / "AuraSkills" / "config.yml", r"^  idle: true$", "  idle: false")

# 7. Essentials custom messages also in messages/ subdir (version dependent).
for name in ("messages_ja.properties", "messages_en.properties"):
    src = PLUGINS / "Essentials" / name
    if src.exists():
        dst = PLUGINS / "Essentials" / "messages" / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)

# 8. DeluxeMenus: register guns menu.
dm = PLUGINS / "DeluxeMenus" / "config.yml"
if dm.exists():
    s = dm.read_text(encoding="utf-8", errors="replace")
    if "guns:" not in s:
        s = s.replace("gui_menus:", "gui_menus:\n  guns:\n    file: guns.yml", 1)
        dm.write_text(s, encoding="utf-8")
        print("edited: DeluxeMenus config (guns menu)")

print("done")
