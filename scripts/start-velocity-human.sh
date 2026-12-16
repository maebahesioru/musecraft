#!/bin/bash
# Human proxy: online-mode (Microsoft auth), spectators only.
# Game-port tunnels must target this proxy's port (25568), never the bot proxy.
set -euo pipefail
cd "$(dirname "$0")/../velocity-human"
JAVA=/usr/lib/jvm/java-21-openjdk/bin/java
exec "$JAVA" -Xms512M -Xmx1G -XX:+UseG1GC -XX:G1HeapRegionSize=4M \
  -XX:+UnlockExperimentalVMOptions -XX:+ParallelRefProcEnabled \
  -XX:+AlwaysPreTouch -XX:MaxInlineLevel=15 \
  -jar ../velocity/velocity.jar
