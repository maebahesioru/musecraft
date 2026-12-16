#!/bin/bash
# Deploy musecraft code/config to the main PC (run ON the main PC, from a
# checkout or after rsync). Data, world, jars and secrets are never touched.
#   ~/musecraft/{gateway,docs,scripts,velocity,velocity-human,server/config}
# Plugin jar must be built separately and placed in server/plugins/Musecraft.jar.
set -euo pipefail
SRC="${1:-$HOME/musecraft-src}"
DST="$HOME/musecraft"
mkdir -p "$DST/gateway" "$DST/docs" "$DST/scripts" "$DST/velocity" "$DST/velocity-human" "$DST/server/config"
cp "$SRC/gateway/server.js" "$DST/gateway/server.js"
cp "$SRC/docs/"*.md "$DST/docs/"
cp "$SRC/scripts/"*.sh "$DST/scripts/"
chmod +x "$DST/scripts/"*.sh
cp "$SRC/velocity/velocity.toml" "$DST/velocity/velocity.toml"
cp "$SRC/velocity-human/velocity.toml" "$DST/velocity-human/velocity.toml"
# anti-xray: only seed the config if Paper has not generated one yet
if [ ! -f "$DST/server/config/paper-world-defaults.yml" ]; then
  cp "$SRC/server/config/paper-world-defaults.yml" "$DST/server/config/paper-world-defaults.yml"
fi
systemctl --user restart musecraft-purpur musecraft-velocity musecraft-velocity-human musecraft-gateway
systemctl --user --no-pager --plain list-units 'musecraft-*' | grep -E 'musecraft|UNIT'
