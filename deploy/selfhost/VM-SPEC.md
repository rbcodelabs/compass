# VM spec: `compass-selfhost`

Build to match, then hand over SSH. Mirrors the homelab conventions in the vault note `Agent How-Tos/Proxmox Homelab.md`.

| Item | Value |
|---|---|
| Name / VMID | `compass-selfhost` / `206` (next free after 205) |
| Base | Clone of template VMID 101 (Ubuntu 26.04 cloud image, user `rick`, `mac-personal` key, guest agent baked in) |
| CPU / RAM | 4 vCPU, **8 GiB fixed** (balloon off). 16 GiB only if you also want agent sandboxes in Phase 2 |
| Disk | 100 GB `scsi0` on `local-lvm` (`qm resize 206 scsi0 100G`), discard on |
| Network | `vmbr0`, static `192.168.68.247/22`, gw `192.168.68.1` (confirm unused; reserve by MAC in the router) |
| Boot | `onboot 1` |
| Hostname | `compass-selfhost`; DNS name `compass.lan` (or your choice) pointing at the IP |
| Packages | **Rootless Podman 5.x** (installed by `migrate-to-vm.sh`; matches dev-builder), `curl`, `zstd`, `postgresql-client`. The Docker/compose/Caddy layout in this directory is the older Phase 1 design; the homelab variant is `homelab/RUNBOOK.md` |
| User | `rick`, key-only SSH, passwordless sudo, lingering enabled (so user units start at boot) |
| Ports | Inbound 22 (LAN/Tailscale), 80, 443 (LAN/Tailscale). 3000 and 5432 stay on loopback. No router port forwards |
| Optional | Tailscale on the VM (`--ssh`), for `https://compass-selfhost.<tailnet>.ts.net` instead of Caddy's internal CA |

## Host RAM is the constraint

`rvo` is fully committed (~63 of 64 GiB across 200/201/202/203/205/300; win-test off). Check `free -m` on the host before cloning. Options to find 8 GiB:
1. Shrink `llm-server` (300) from 18 to 12 GiB (restart ~2 min), or
2. Shrink `dev-builder` / a test worker, or
3. Skip a dedicated Postgres: Postgres 16 already runs on `dev-postgres` (200). Not recommended: it is a shared dev DB.

## Create commands (run on `rvo`)

```sh
qm clone 101 206 --name compass-selfhost --full
qm set 206 --cores 4 --memory 8192 --balloon 0 --onboot 1 --ipconfig0 "ip=192.168.68.247/22,gw=192.168.68.1"
qm resize 206 scsi0 100G
qm start 206
qm guest exec 206 -- netplan apply     # first-boot static-IP race gotcha
```

The hands-on steps with confirmations and undo are in `homelab/PROXMOX-VM206.md`; then `migrate-to-vm.sh` does the rest (no Docker install: the units use rootless Podman).
