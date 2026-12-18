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

# 9. No join chat spam: disable every plugin update checker / update
# notification and the Essentials join MOTD + no-new-mail notice.
# (User report 2026-12-18: plugin update notices flooded chat on join.
# QualityArmory sendOnJoin stays: it sends the gun resource pack.
# EvenMoreFish has no config toggle for its update notice.)
sub(SERVER / "config" / "paper-global.yml",
    r"^(update-checker:\n(?:.*\n)*?  enabled:) true$", r"\1 false")
sub(ess, r"^update-check: true$", "update-check: false")
sub(ess, r"^notify-no-new-mail: true$", "notify-no-new-mail: false")
sub(ess, r"^delay-motd: 0$", "delay-motd: -1")
for rel, pat, repl in [
    ("Vault/config.yml", r"^update-check: true$", "update-check: false"),
    ("ViaVersion/config.yml", r"^check-for-updates: true$",
     "check-for-updates: false"),
    ("PlaceholderAPI/config.yml", r"^check_updates: true$",
     "check_updates: false"),
    ("DeluxeMenus/config.yml", r"^check_updates: true$",
     "check_updates: false"),
    ("EconomyShopGUI/config.yml", r"^update-checking: true$",
     "update-checking: false"),
    ("QuickShop-Hikari/config.yml", r"^updater: true$", "updater: false"),
    ("AuraSkills/config.yml", r"^check_for_updates: true$",
     "check_for_updates: false"),
    ("QualityArmory/config.yml", r"^AUTO-UPDATE: true$",
     "AUTO-UPDATE: false"),
    ("Quests/config.yml", r"^update-check: true$", "update-check: false"),
    ("Orderium/config.yml", r"^check-for-updates: true$",
     "check-for-updates: false"),
    ("GrimAC/config.yml", r"^check-for-updates: true$",
     "check-for-updates: false"),
    ("CoreProtect/config.yml", r"^check-updates: true$",
     "check-updates: false"),
    ("Jobs/generalConfig.yml", r"^  NewVersion: true$",
     "  NewVersion: false"),
    ("AxTrade/config.yml",
     r"^(update-notifier:\n(?:.*\n)*?  enabled:) true$", r"\1 false"),
    ("AxTrade/config.yml", r"^  on-join: true$", "  on-join: false"),
    ("atrain/config.yml", r"^  auto_check: true$", "  auto_check: false"),
    ("Towny/settings/config.yml", r"^    alerts: 'true'$",
     "    alerts: 'false'"),
    ("GravesX/config/config.yml", r"^    check: true$",
     "    check: false"),
    ("BetonQuest/config.yml", r"^(updater:\n)  enabled: true$",
     r"\1  enabled: false"),
    ("BetonQuest/config.yml", r"^  ingame_notification: true$",
     "  ingame_notification: false"),
]:
    sub(PLUGINS / rel, pat, repl)

# 10. Pure survival: spawn protection must never make bots invincible.
# (User report 2026-12-18: production spawn region had mob-damage: deny,
# so zombies surrounding the bot at spawn dealt no damage. The committed
# regions.yml already omits it; strip it here too so drift cannot return.
# mob-spawning/pvp/build protection stays.)
wg_regions = PLUGINS / "WorldGuard" / "worlds" / "world" / "regions.yml"
sub(wg_regions, r"mob-damage: deny, ", "")
sub(wg_regions, r", mob-damage: deny", "")

print("done")
