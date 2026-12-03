# VM 206 `compass-selfhost`: hands-on Proxmox steps (everything else is `migrate-to-vm.sh`)

Run on your Mac with the `proxmox` ssh alias (`root@192.168.68.59`). Podman is installed by the migration script: **do not install Docker**. The user `rick` and your key already come from template 101.

## 1. Headroom and address

```sh
ssh proxmox 'free -m; echo; qm list; echo; qm status 206; echo; qm config 300 | grep -E "^(memory|balloon|cores|onboot)"; echo; (ping -c2 -W1 192.168.68.247 || echo "no ping answer"); arping -I vmbr0 -c3 192.168.68.247 || echo "no ARP answer"'
```
Confirm: `qm status 206` says the VM does not exist, ping and ARP get **no** answer (the address is free), and `qm config 300` shows `memory: 18432` (and no `balloon` or `balloon: 0`). Also check the router has no lease for `.247`.

## 2. Free 8 GiB from llm-server (VMID 300), about 2 minutes of downtime

```sh
ssh proxmox 'qm shutdown 300 --timeout 120 && qm set 300 --memory 10240 && qm start 300'
```
Confirm: `ssh proxmox 'qm config 300 | grep ^memory'` shows `memory: 10240`; after ~1 minute `ssh llm-server 'free -m | sed -n 2p; systemctl is-active ollama'` shows about 10 GB total and `active`; `curl -s http://192.168.68.252:11434/api/tags | head -c 80` answers. Then `ssh proxmox 'free -m | sed -n 2p'` shows at least 9000 MiB available (8 GiB for the VM plus margin).
Caution: the GPU is passed through to 300, so its RAM is pinned; models that spill from the 20 GB of VRAM into system RAM will be limited by 10 GiB.
**Undo:** `ssh proxmox 'qm shutdown 300 --timeout 120; qm set 300 --memory 18432; qm start 300'`

## 3. Clone template 101 to VM 206

```sh
ssh proxmox 'qm clone 101 206 --name compass-selfhost --full && qm set 206 --cores 4 --memory 8192 --balloon 0 --onboot 1 --ipconfig0 "ip=192.168.68.247/22,gw=192.168.68.1" --description "Compass self-hosted (rootless podman)" && qm resize 206 scsi0 100G && qm config 206'
```
Confirm in the `qm config 206` output: `cores: 4`, `memory: 8192`, `balloon: 0`, `onboot: 1`, `ipconfig0: ip=192.168.68.247/22,gw=192.168.68.1`, `scsi0: ... size=100G`. If `scsi0` lacks `discard=on`: `ssh proxmox 'qm set 206 --scsi0 local-lvm:vm-206-disk-0,discard=on'` (use the volume name shown by `qm config 206`).

## 4. First boot

```sh
ssh proxmox 'qm start 206'; sleep 90
ssh proxmox 'qm agent 206 ping && qm guest exec 206 -- netplan apply; qm agent 206 network-get-interfaces | grep -c 192.168.68.247'
```
The first boot runs a package upgrade (30 to 60 s) and cloud-init can lose the static-address race; `netplan apply` fixes that. Confirm: the last command prints `1` or more.
Then: `ssh rick@192.168.68.247 'hostname; cloud-init status --wait; df -h / | sed -n 2p; free -m | sed -n 2p; sudo -n true && echo sudo-ok'` shows hostname `compass-selfhost` (else `sudo hostnamectl set-hostname compass-selfhost`), `status: done`, about 98 G on `/`, about 7.7 GiB of RAM, `sudo-ok`.
Optional restore point: `ssh proxmox 'qm snapshot 206 clean-base'`.

## 5. Authorize the claude-box key (so the migration script can run from there)

```sh
ssh rick@192.168.68.247 'umask 077; mkdir -p ~/.ssh; echo "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEfBDWemOQyp01il7r02y7qt5YC4L9a+c/4RNuSbpWn6 claude-box testq" >> ~/.ssh/authorized_keys; sort -u -o ~/.ssh/authorized_keys ~/.ssh/authorized_keys; wc -l ~/.ssh/authorized_keys'
```
Confirm: it prints a line count of 2 or more (the template key plus this one). The key fingerprint is `SHA256:ejla4y3h4xVUcsbfefQ5HjM715YLceOGTlg2O9tV55Q`. I will test the login from claude-box myself.

## 6. Tell me "VM is ready"

I then run `deploy/selfhost/migrate-to-vm.sh --dry-run`, then the real run. dev-builder stays the live instance throughout.
