# mcliflare per-session container image.
#
# Contains: Node.js 24 + @anthropic-ai/claude-code@2.1.112 (pinned) +
# a thin entrypoint that spawns claude under a PTY (via node-pty) and
# streams JSON frames over stdio so the orchestrator can bridge to
# xterm.js in the browser.
#
# Why 2.1.112 pin: rc.113+ has an ARM64 shebang bug that breaks under
# certain container runtimes. 2.1.112 is the last known-good pin.
#
# Build:
#   docker build -t mcliflare/claude:2.1.112 container/
#
# Runtime:
#   docker run --rm -i \
#     -e CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-... \
#     -e MCLIFLARE_COLS=80 -e MCLIFLARE_ROWS=24 \
#     mcliflare/claude:2.1.112
#
# The container reads its wire protocol on stdin, writes to stdout.
# The orchestrator (server/session.js) wraps that in a WebSocket.

FROM node:24-alpine

# System deps for node-pty compile + user tools claude may exec (git, ripgrep)
RUN apk add --no-cache \
      python3 make g++ \
      bash git ripgrep curl ca-certificates \
    && rm -rf /var/cache/apk/*

# Non-root user for the session (defense in depth)
RUN adduser -D -h /home/session -s /bin/bash session

# Install pinned claude-code as root so the binary is on PATH for all users
RUN npm install -g @anthropic-ai/claude-code@2.1.112 \
    && npm install -g node-pty@1.0.0 \
    && npm cache clean --force

# Entrypoint owns spawning claude under a PTY + speaking the stdio protocol
COPY entrypoint.js /usr/local/lib/mcliflare/entrypoint.js
RUN chmod 755 /usr/local/lib/mcliflare/entrypoint.js

USER session
WORKDIR /home/session

# CLAUDE_CONFIG_DIR pinned so ~/.claude is deterministic per container
ENV CLAUDE_CONFIG_DIR=/home/session/.claude
ENV TERM=xterm-256color
ENV LANG=C.UTF-8

# Entrypoint reads control JSON from stdin, writes PTY bytes + control JSON
# to stdout. See server/session.js for the exact frame protocol.
ENTRYPOINT ["node", "/usr/local/lib/mcliflare/entrypoint.js"]
