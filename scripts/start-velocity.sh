#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../velocity"
JAVA=/usr/lib/jvm/java-25-openjdk/bin/java # Velocity 4.4.1 (26.4 login) requires Java 25
exec "$JAVA" -Xms512M -Xmx1G -XX:+UseG1GC -XX:G1HeapRegionSize=4M \
  -XX:+UnlockExperimentalVMOptions -XX:+ParallelRefProcEnabled \
  -XX:+AlwaysPreTouch -XX:MaxInlineLevel=15 \
  -jar velocity.jar
