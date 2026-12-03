# VM spec for a self-hosted Compass (homelab variant)

A reference for a small VM that runs the rootless Podman homelab instance described in [`homelab/RUNBOOK.md`](homelab/RUNBOOK.md). Adjust names, addresses and sizes to your environment. The Docker Compose + Caddy layout elsewhere in this directory (`compose.yaml`, `Caddyfile`) is the older single-VM design with agents disabled.

| Item | Suggested value |
|---|---|
| Base | An Ubuntu 24.04+/26.04 cloud image (any systemd distro with Podman 5.x works), a normal user with key-only SSH and passwordless sudo, qemu guest agent installed |
| CPU / RAM | 4 vCPU and **8 GiB fixed** (no balloon). The Next.js build and one agent sandbox at a time fit with a 4 GB swap file (the migration script adds one). Use 16 GiB if several agent sandboxes run at once |
| Disk | 100 GB is comfortable: images ~3 GB each, the agent golden image ~3 GB, database and backups small. `bin/upgrade.sh` needs >= 8 GB free to build |
| Network | A static address on your LAN, reserved in your router. Inbound: SSH. The app listens on 3180 on the LAN (or only on a tailnet through `tailscale serve`, see the runbook). Nothing is forwarded from the internet |
| Boot | Start the VM on host boot |
| Packages | Rootless Podman 5.x (installed by `migrate-to-vm.sh`), `curl`, `zstd`, `postgresql-client` |
| User | One non-root user with `loginctl enable-linger <user>` so the user units start at boot |

## Memory on the hypervisor

If the host has no spare RAM, shrink another guest first (check `free -m` on the host), and write down how to undo it. A passed-through GPU guest pins its RAM, so shrink it only with a restart.

## Create the VM (Proxmox example)

```sh
qm clone <template-id> <new-id> --name compass-selfhost --full
qm set <new-id> --cores 4 --memory 8192 --balloon 0 --onboot 1 --ipconfig0 "ip=<vm-ip>/<prefix>,gw=<gateway>"
qm resize <new-id> scsi0 100G
qm start <new-id>
qm guest exec <new-id> -- netplan apply     # a first-boot static-IP race can leave cloud-init's address unapplied
```

Then run `migrate-to-vm.sh` (from a machine that can ssh to the old host and the new VM) or `homelab/bin/install.sh` on a fresh VM. No Docker is needed: the units use rootless Podman.
