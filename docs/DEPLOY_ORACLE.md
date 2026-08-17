# Deploy mcliflare to Oracle Cloud Always Free

**Time:** 20–30 minutes (mostly waiting for VM provision + first Docker build).
**Cost:** $0 forever. Oracle Always Free tier gives you a 4-OCPU / 24-GB-RAM ARM Ampere A1 VM with no expiration.

Result: `https://mcliflare.mobilecli.com` (or whatever subdomain you pick) serves the real Claude Code CLI in every visitor's browser, using their own subscription, in an isolated Docker container per session.

---

## Step 1 — Sign up for Oracle Cloud (skip if already have an account)

1. Go to https://cloud.oracle.com/ → **Sign up for free**
2. Verify email, add a credit card (they will NOT charge you — Always Free = permanently free, no billing after the 30-day trial credits expire either)
3. Pick a home region. **US-Ashburn**, **US-Phoenix**, and **UK-London** have the best ARM capacity — European regions are usually out of ARM stock.

## Step 2 — Provision the ARM VM

1. Console → **Compute → Instances → Create instance**
2. Name: `mcliflare`
3. Image and shape:
   - Change image → **Canonical Ubuntu 22.04**
   - Change shape → **Ampere → VM.Standard.A1.Flex**
   - OCPUs: `2`  (leaves you 2 OCPUs for future / other free VMs)
   - Memory (GB): `12`
4. Networking → **Assign a public IPv4 address** (checked by default)
5. SSH keys → paste your **public key** (`cat ~/.ssh/id_ed25519.pub`) or let Oracle generate one and download
6. Click **Create**. Wait ~2 minutes for state to become `RUNNING`.

If you get "Out of capacity" — try a different **availability domain** (AD-1 / AD-2 / AD-3) in the same region, or a different home region. Oracle rotates ARM capacity constantly.

## Step 3 — Open ports 80 + 443

Oracle security lists ship closed except SSH. Two places to open:

**VCN security list (cloud firewall):**
1. Console → **Networking → Virtual cloud networks → vcn-mcliflare → Security Lists → Default**
2. Add ingress rules:
   - Source `0.0.0.0/0`, IP protocol `TCP`, destination port range `80`
   - Same for port `443`

**VM iptables (host firewall):** the deploy script handles this automatically.

## Step 4 — Point your domain at the VM

Get the VM's public IP from the console (Instances → mcliflare → Public IP).

In your DNS provider (Cloudflare, Namecheap, Google Domains, whoever hosts mobilecli.com):

```
Type:  A
Name:  mcliflare
Value: <PUBLIC_IP_FROM_ORACLE>
TTL:   300 (5 min)
Proxy: OFF (if Cloudflare — Caddy needs direct connection for Let's Encrypt HTTP-01 challenge)
```

Wait 1–2 minutes for propagation. Verify:
```bash
dig +short mcliflare.mobilecli.com    # should print the Oracle IP
```

## Step 5 — SSH in and run the one-command deploy

```bash
ssh -i ~/.ssh/id_ed25519 ubuntu@<PUBLIC_IP>

# On the Oracle VM:
curl -fsSL https://raw.githubusercontent.com/MobileDevCLI/mcliflare/master/scripts/deploy-oracle.sh \
  | MCLIFLARE_DOMAIN=mcliflare.mobilecli.com bash
```

The script:
- Installs Docker, Caddy, Node.js
- Opens iptables 80/443
- Clones the repo to `/opt/mcliflare`
- Builds the per-session container image (~2 min on ARM)
- Writes `/etc/caddy/Caddyfile` with your domain + Let's Encrypt auto-HTTPS
- Writes `/etc/systemd/system/mcliflare.service` for auto-restart on boot
- Verifies `https://<your-domain>/api/healthz` returns 200

Expected final line:
```
[mcliflare] PUBLIC ENDPOINT LIVE: https://mcliflare.mobilecli.com
[mcliflare]    {"ok":true,"version":"0.0.1","sessions":0,"image":"mcliflare/claude:2.1.112"}
```

## Step 6 — Wire mcli.mobilecli.com to open mcliflare

Edit `~/mcli-web/drawer.js` — add the entry (or update the existing "Claude Code" entry):

```js
{ label: 'Claude Code (mcliflare)', url: 'https://mcliflare.mobilecli.com/',
  category: 'AI', note: 'real Claude Code CLI · isolated container · your subscription' },
```

Commit + push → Vercel redeploys → drawer entry works.

## Step 7 — Use it

1. Open https://mcliflare.mobilecli.com/ on any device (phone, iPad, laptop)
2. Splash asks for `CLAUDE_CODE_OAUTH_TOKEN` — generate one on any machine that has `claude` installed:
   ```bash
   claude setup-token
   # copy the sk-ant-oat01-... string it prints
   ```
3. Paste, hit **Start session**
4. Real Claude Code CLI streams into xterm.js in your browser
5. On disconnect (or 30-min idle), the container is destroyed. Token evaporates.

## Ops runbook

- **Logs:** `sudo journalctl -u mcliflare -n 100 -f` (orchestrator) and `sudo journalctl -u caddy -n 100 -f` (HTTPS)
- **Restart orchestrator:** `sudo systemctl restart mcliflare`
- **Update to new mcliflare version:** re-run the deploy script (it's idempotent — pulls latest git, rebuilds if Dockerfile changed)
- **Kill runaway container:** `docker kill ses_<hex>` (session id from `docker ps`)
- **Metrics:** `curl -s https://mcliflare.mobilecli.com/api/healthz` shows active session count

## When Oracle runs out of ARM capacity in every AD

Alternatives with equivalent cost profile:
- **Google Cloud e2-micro Always Free** — 1 vCPU / 1 GB RAM, us-central/west/east. Smaller but works for personal use (1-2 concurrent sessions).
- **Hetzner CX22** — €4.35/mo (not free, but cheapest reliable option; ARM64 CAX11 is even cheaper at €3.29/mo).
- **Your own phone via Termux Docker (Invention #171)** — free, works, requires phone charging + on your Wi-Fi.

All three take the same `deploy-oracle.sh` script with minor tweaks (see `docs/DEPLOY_*.md` when written).
