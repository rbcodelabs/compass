#!/usr/bin/env bash
set -euo pipefail
cp /home/rick/compass-lan-test/app.conf.env.pre-vm207 /home/rick/compass-lan-test/app.conf.env
cp /home/rick/.config/containers/systemd/compass-lan-test-app.container.pre-vm207 \
   /home/rick/.config/containers/systemd/compass-lan-test-app.container
systemctl --user disable --now compass-sbx-tunnel.service || true
systemctl --user daemon-reload
systemctl --user enable --now compass-sbx-podman.service
systemctl --user restart compass-lan-test-app.service
/home/rick/compass-lan-test/bin/wait-healthy.sh
echo "ROLLBACK COMPLETE & HEALTHY"
