#!/bin/bash
# Human proxy: online-mode (Microsoft auth), spectators only.
# Game-port tunnels must target this proxy's port (25568), never the bot proxy.
set -euo pipefail
cd "$(dirname "$0")/../velocity-human"
# Human proxy runs its own Velocity 4.4.1 jar (26.4 login support, Java 25);
# ViaVersion lives on the Purpur backend and translates 26.4 -> 1.21.11.
# The bot proxy keeps Velocity 3.4 (../velocity/velocity.jar).
JAVA=/usr/lib/jvm/java-25-openjdk/bin/java
[ -x "$JAVA" ] || JAVA=/usr/lib/jvm/java-21-openjdk/bin/java
JAR=velocity.jar
[ -f "$JAR" ] || JAR=../velocity/velocity.jar
exec "$JAVA" -Xms512M -Xmx1G -XX:+UseG1GC -XX:G1HeapRegionSize=4M \
  -XX:+UnlockExperimentalVMOptions -XX:+ParallelRefProcEnabled \
  -XX:+AlwaysPreTouch -XX:MaxInlineLevel=15 \
  -jar "$JAR"
