#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../velocity"
JAVA=/usr/lib/jvm/java-21-openjdk/bin/java
exec "$JAVA" -Xms512M -Xmx1G -XX:+UseG1GC -XX:G1HeapRegionSize=4M \
  -XX:+UnlockExperimentalVMOptions -XX:+ParallelRefProcEnabled \
  -XX:+AlwaysPreTouch -XX:MaxInlineLevel=15 \
  -jar velocity.jar
