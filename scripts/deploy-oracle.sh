#!/usr/bin/env bash
# scripts/deploy-oracle.sh — bootstrap a fresh Oracle Cloud Always Free
# ARM Ubuntu VM into a live mcliflare host with real HTTPS.
#
# Prereqs (do these in the Oracle Cloud web console first — see
# docs/DEPLOY_ORACLE.md for the walkthrough):
#   1. Signed up for Oracle Cloud, provisioned an ARM Ampere A1 compute
#      instance (Ubuntu 22.04 or later, at least 2 OCPU / 8 GB RAM).
#   2. Attached a public IP.
#   3. Opened ingress ports 80 + 443 on the VCN security list AND ran
#      `sudo iptables -I INPUT -p tcp -m state --state NEW -m tcp --dport 80 -j ACCEPT`
#      and same for 443 (Oracle Ubuntu images ship with iptables closed).
#   4. Pointed your domain (e.g. mcliflare.mobilecli.com) DNS A record at
#      the VM's public IP.
#
# Then ssh in as `ubuntu` and run:
#   curl -fsSL https://raw.githubusercontent.com/MobileDevCLI/mcliflare/master/scripts/deploy-oracle.sh | \
#     MCLIFLARE_DOMAIN=mcliflare.mobilecli.com \
#     bash
#
# What this script does:
#   - apt install docker.io docker-compose-plugin git caddy
#   - Adds `ubuntu` user to docker group
#   - Opens iptables 80/443 + persists via netfilter-persistent
#   - Clones mcliflare to /opt/mcliflare
#   - Builds container/mcliflare-claude image
#   - Writes /etc/caddy/Caddyfile with your domain + auto-HTTPS
#   - Writes /etc/systemd/system/mcliflare.service
#   - Starts everything, verifies /api/healthz returns 200 over HTTPS
#
# Idempotent — safe to re-run.

set -euo pipefail

DOMAIN="${MCLIFLARE_DOMAIN:-}"
INSTALL_DIR="${MCLIFLARE_DIR:-/opt/mcliflare}"
BRANCH="${MCLIFLARE_BRANCH:-master}"
REPO_URL="${MCLIFLARE_REPO:-https://github.com/MobileDevCLI/mcliflare.git}"
CADDY_EMAIL="${MCLIFLARE_EMAIL:-mobiledevcli@gmail.com}"

C_G='\033[32m'; C_Y='\033[33m'; C_R='\033[31m'; C_C='\033[36m'; C_X='\033[0m'
log()  { printf "${C_C}[mcliflare]${C_X} %s\n" "$*"; }
ok()   { printf "${C_G}[mcliflare]${C_X} %s\n" "$*"; }
warn() { printf "${C_Y}[mcliflare]${C_X} %s\n" "$*"; }
die()  { printf "${C_R}[mcliflare]${C_X} %s\n" "$*" >&2; exit 1; }

if [[ -z "$DOMAIN" ]]; then
  die "MCLIFLARE_DOMAIN env is required. Example:  MCLIFLARE_DOMAIN=mcliflare.mobilecli.com $0"
fi
if [[ "$EUID" -eq 0 ]]; then
  warn "running as root — the ubuntu user won't be added to docker group"
  RUNUSER="root"
else
  RUNUSER="$USER"
fi

# ── 1. System deps ────────────────────────────────────────────────────
log "installing system deps (docker, caddy, git)"
sudo apt-get update -q
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q \
  docker.io docker-compose-plugin git curl ca-certificates \
  debian-keyring debian-archive-keyring apt-transport-https iptables-persistent

# Caddy from official Cloudsmith repo (Ubuntu default is often stale)
if ! command -v caddy >/dev/null 2>&1; then
  log "installing caddy"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | \
    sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | \
    sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update -q
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q caddy
fi

# ── 2. iptables (Oracle ships closed) ─────────────────────────────────
log "opening iptables 80 + 443"
sudo iptables -C INPUT -p tcp -m state --state NEW -m tcp --dport 80  -j ACCEPT 2>/dev/null || \
  sudo iptables -I INPUT -p tcp -m state --state NEW -m tcp --dport 80  -j ACCEPT
sudo iptables -C INPUT -p tcp -m state --state NEW -m tcp --dport 443 -j ACCEPT 2>/dev/null || \
  sudo iptables -I INPUT -p tcp -m state --state NEW -m tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save >/dev/null 2>&1 || true

# ── 3. Docker permissions ─────────────────────────────────────────────
if [[ "$RUNUSER" != "root" ]]; then
  if ! groups "$RUNUSER" | grep -q '\bdocker\b'; then
    log "adding $RUNUSER to docker group (re-login required for full effect)"
    sudo usermod -aG docker "$RUNUSER" || true
  fi
fi
sudo systemctl enable --now docker >/dev/null

# ── 4. Clone / update repo ───────────────────────────────────────────
if [[ -d "$INSTALL_DIR/.git" ]]; then
  log "updating existing checkout at $INSTALL_DIR"
  sudo git -C "$INSTALL_DIR" fetch origin "$BRANCH" -q
  sudo git -C "$INSTALL_DIR" reset --hard "origin/$BRANCH" -q
else
  log "cloning $REPO_URL to $INSTALL_DIR"
  sudo mkdir -p "$INSTALL_DIR"
  sudo chown -R "$RUNUSER":"$RUNUSER" "$INSTALL_DIR"
  git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

# ── 5. Build per-session container image ─────────────────────────────
log "building mcliflare/claude:2.1.112 image (~2 min first time on ARM)"
sudo docker build -q -t mcliflare/claude:2.1.112 "$INSTALL_DIR/container/" >/dev/null
ok "container image built"

# ── 6. Install Node deps for the orchestrator ────────────────────────
if ! command -v node >/dev/null 2>&1; then
  log "installing Node.js 20"
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - >/dev/null
  sudo apt-get install -y -q nodejs
fi
(cd "$INSTALL_DIR" && npm install --omit=dev --silent)

# ── 7. Caddyfile ─────────────────────────────────────────────────────
log "writing Caddyfile for $DOMAIN"
sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
{
  email $CADDY_EMAIL
}

$DOMAIN {
  encode zstd gzip
  # WebSocket upgrade passes through to the orchestrator without buffering.
  reverse_proxy 127.0.0.1:8130 {
    header_up Host {host}
    header_up X-Real-IP {remote_host}
    header_up X-Forwarded-For {remote_host}
    header_up X-Forwarded-Proto https
  }
  header {
    # HSTS after Caddy auto-issues Let's Encrypt cert
    Strict-Transport-Security "max-age=31536000; includeSubDomains"
    X-Content-Type-Options "nosniff"
    Referrer-Policy "no-referrer"
  }
  log {
    output file /var/log/caddy/mcliflare.log {
      roll_size 50mb
      roll_keep 5
    }
    format console
  }
}
EOF
sudo mkdir -p /var/log/caddy
sudo systemctl restart caddy
ok "caddy reloaded — Let's Encrypt cert issued on first https:// hit"

# ── 8. systemd unit for the orchestrator ─────────────────────────────
log "installing systemd unit mcliflare.service"
sudo tee /etc/systemd/system/mcliflare.service >/dev/null <<EOF
[Unit]
Description=mcliflare — real Claude Code CLI browser sandbox
After=docker.service network-online.target
Requires=docker.service

[Service]
Type=simple
User=$RUNUSER
Group=docker
WorkingDirectory=$INSTALL_DIR
Environment=MCLIFLARE_PORT=8130
Environment=MCLIFLARE_HOST=127.0.0.1
Environment=MCLIFLARE_IMAGE=mcliflare/claude:2.1.112
Environment=MCLIFLARE_ORIGIN=https://$DOMAIN,https://mcli.mobilecli.com
Environment=MCLIFLARE_MAX_SESSIONS=20
ExecStart=/usr/bin/node $INSTALL_DIR/server/index.js
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now mcliflare
sleep 2

# ── 9. Verify ─────────────────────────────────────────────────────────
log "verifying local orchestrator + public HTTPS endpoint"
LOCAL=$(curl -fsS -m 5 http://127.0.0.1:8130/api/healthz || echo "DOWN")
if [[ "$LOCAL" == "DOWN" ]] || ! echo "$LOCAL" | grep -q '"ok":true'; then
  warn "local /api/healthz failed — journalctl -u mcliflare -n 40"
  sudo journalctl -u mcliflare -n 40 --no-pager | tail -30
  die "orchestrator not responding locally"
fi
ok "local orchestrator: $LOCAL"

log "waiting for Let's Encrypt cert (up to 60s)..."
for i in $(seq 1 20); do
  sleep 3
  CODE=$(curl -fsSo /dev/null -m 5 -w "%{http_code}" "https://$DOMAIN/api/healthz" || echo "000")
  if [[ "$CODE" == "200" ]]; then
    PUBLIC=$(curl -fsS -m 5 "https://$DOMAIN/api/healthz")
    ok "PUBLIC ENDPOINT LIVE: https://$DOMAIN"
    ok "   $PUBLIC"
    echo
    echo "Add this to mcli.mobilecli.com's drawer to link visitors:"
    echo "    https://$DOMAIN/"
    echo
    exit 0
  fi
done

warn "public HTTPS did not respond in 60s"
warn "check: sudo journalctl -u caddy -n 40 --no-pager"
warn "common cause: DNS A record for $DOMAIN not yet pointing at this VM's public IP"
sudo journalctl -u caddy -n 40 --no-pager | tail -20
exit 1
