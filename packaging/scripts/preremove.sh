#!/bin/sh
if [ -d /run/systemd/system ]; then
  systemctl stop nexuscontrol >/dev/null 2>&1 || true
  systemctl disable nexuscontrol >/dev/null 2>&1 || true
fi
