# Running Clopen

Clopen is one program with one folder of data. It runs on your own computer, on a Linux server, or in Docker. Pick the way that fits you:

| You have | Do this |
| --- | --- |
| Your own computer (macOS, Linux, Windows) | [On your computer](#on-your-computer) |
| A Linux server (VPS) | [On a server, in one command](#on-a-server-in-one-command) |
| Docker, Dokploy, Coolify, Portainer | [With Docker](#with-docker) |
| Railway, Render, Fly.io | [On a hosting platform](#on-a-hosting-platform) |
| Kubernetes | [On Kubernetes](#on-kubernetes) |

Whichever you pick, `clopen doctor` checks the setup and says what to fix. In the app, the same check is at **Settings → Machine → Health**.

> Clopen opens over **https**, or at `http://localhost` on the computer it runs on. Plain `http://` from another device doesn't work: browsers keep the features Clopen needs (passkeys, clipboard, camera for the preview) for secure pages. Each way below gets you https.

---

## On your computer

1. Install [Bun](https://bun.sh).
2. Install and start Clopen:

   ```bash
   bun add -g @myrialabs/clopen
   clopen --open
   ```

That's it. Clopen opens in your browser and walks you through setup.

To keep it running without a terminal open — and start it with the computer:

```bash
clopen service install
```

It starts when you sign in (macOS, Windows) or with the machine (Linux). Both macOS and Windows let you switch startup items off, and then it won't start after a restart:

- **macOS** lists it as **“bun” by Jarred Sumner** — the maker of Bun, which Clopen runs on — under *System Settings → General → Login Items & Extensions → Allow in the Background*. Keep it on.
- **Windows** lists it as **Clopen** under *Settings → Apps → Startup*. Keep it on.

`clopen service status` says when it won't start on its own, and why.

To use it from your phone too, turn on **With Login** in setup, then add the phone from **Remote Access → Add a device**.

---

## On a server, in one command

For a fresh Linux server (Ubuntu, Debian, Fedora — Intel/AMD or ARM). Sign in to it with ssh and run:

```bash
curl -fsSL https://raw.githubusercontent.com/myrialabs/clopen/main/install.sh | sudo bash
```

It installs everything, keeps Clopen running, and ends with a link to set it up. Open that link.

The address it gives is free and works right away, but it is **temporary**: it changes when the server restarts (updates keep it). If it ever stops working, Clopen gets a new one and sends it to you — as a notification, and in Telegram if you linked it. For an address that stays, use a domain:

1. At your domain provider, add an **A record** for a name (say `clopen.example.com`) pointing to your server's IP address.
2. Run the installer with that name:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/myrialabs/clopen/main/install.sh | sudo CLOPEN_DOMAIN=clopen.example.com bash
   ```

   It sets up [Caddy](https://caddyserver.com), which gets the https certificate on its own.

**Later:**

| | |
| --- | --- |
| Update | Run the installer again (or **Settings → Updates**) |
| Check the setup | `sudo clopen doctor` |
| Can't sign in | `sudo clopen recover` |
| Logs | `sudo clopen logs` |

Clopen runs as a `clopen` user, not as root: the agents run commands as that user.

**Memory:** 2 GB is comfortable. With 1 GB, add swap or installs and long chats get stopped:

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

---

## With Docker

```bash
docker run -d --name clopen --restart unless-stopped \
  -p 9141:9141 -v clopen_data:/data \
  ghcr.io/myrialabs/clopen
docker logs clopen
```

The log shows a **setup code**. On the same computer, open `http://localhost:9141` — no code needed. From anywhere else you need https first (below), then enter the code.

Or with Compose — save [docker-compose.yml](../docker-compose.yml) and run `docker compose up -d`.

Everything lives in the `/data` volume: data, agent sign-ins, projects, and Clopen's own updates (an update from **Settings → Updates** survives a restart; a newer image moves the volume to its version). Back up that volume and you have backed up Clopen.

**https:**

- **Dokploy, Coolify, Portainer with a proxy:** add a domain to the service, pointing at port **9141**. The platform does https. WebSockets must be allowed (they are by default on Dokploy and Coolify).
- **No domain:** set `CLOPEN_TUNNEL=1` in the environment. The log then shows a free https address (temporary: it changes when the container restarts).

**Your projects:** clone them inside Clopen (they stay in the volume), or mount a folder from the machine:

```yaml
    volumes:
      - clopen_data:/data
      - ./projects:/projects
```

**Commands:** `docker exec clopen clopen doctor`, `docker exec clopen clopen recover`, `docker exec clopen clopen logs`.

**Can't run commands** (a hosting panel with no shell)? To get back in, set `CLOPEN_RECOVERY=1` in the environment and restart: the log shows a one-time sign-in link. Remove it afterwards.

**Settings** (environment variables):

| Variable | |
| --- | --- |
| `CLOPEN_PORT` | Port Clopen opens on (default 9141) |
| `CLOPEN_TUNNEL=1` | A free https address |
| `CLOPEN_RECOVERY=1` | Print a one-time sign-in link at start |
| `CLOPEN_PROXY_HOPS=2` | How many proxies stand in front of Clopen, when there is more than one (see [Your own proxy](#your-own-proxy)) |
| `CLOPEN_TRUSTED_PROXIES=172.18.0.3` | Which proxies may say who a visitor is: addresses or ranges, separated by commas (see [Your own proxy](#your-own-proxy)) |
| `CLOPEN_DEBUG=true` | More detail in the log |

**More tools:** the image has git, ssh and what the browser preview needs. Agents and Chrome install from **Settings → Agents → Install**. For system packages of your own, build on it:

```dockerfile
FROM ghcr.io/myrialabs/clopen
RUN apt-get update && apt-get install -y python3 build-essential && rm -rf /var/lib/apt/lists/*
```

### Older setups

The `docker-compose.yml` from before 0.4.52 ran Clopen as root, with its data at `/root/.clopen`.

- **Keep it as it is:** it still works. The image sees the old layout and runs it the old way.
- **Move to the new layout:** use the new [docker-compose.yml](../docker-compose.yml) and keep the volume name `clopen_data` — your data moves over by itself on the first start. If you had projects in `./projects`, add `- ./projects:/root/projects` under `volumes` so Clopen finds them where it left them.

---

## On a hosting platform

Clopen keeps its data on disk and holds connections open, so the platform needs **a persistent volume** and **one always-on instance**. Deploy the image `ghcr.io/myrialabs/clopen` and:

| Platform | Volume | Notes |
| --- | --- | --- |
| Railway | Add a volume, mount path `/data` | Generate a domain for the service |
| Render | Add a disk, mount path `/data` | Needs a paid instance (disks aren't on free) |
| Fly.io | `fly volumes create clopen_data`, mount at `/data` | Keep one machine; turn off auto-stop |

Clopen opens on port **9141**, and the port the platform picks for the domain works too — there is nothing to set. The setup code is in the platform's log view.

**Doesn't work:** serverless platforms (Vercel, Netlify, Cloud Run, Lambda), shared hosting with cPanel or PHP only, and anything without a persistent disk. Clopen also needs its own address: it can't live under a path like `example.com/clopen`.

---

## On Kubernetes

One replica, a volume at `/data`, and the volume group set to 1000:

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: clopen
spec:
  replicas: 1
  serviceName: clopen
  selector:
    matchLabels: { app: clopen }
  template:
    metadata:
      labels: { app: clopen }
    spec:
      securityContext:
        fsGroup: 1000
      containers:
        - name: clopen
          image: ghcr.io/myrialabs/clopen:latest
          ports:
            - containerPort: 9141
          volumeMounts:
            - { name: data, mountPath: /data }
          readinessProbe:
            httpGet: { path: /api/health, port: 9141 }
          resources:
            requests: { memory: 1Gi }
            limits: { memory: 4Gi }
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        resources:
          requests: { storage: 20Gi }
```

Expose it through your ingress with https. For ingress-nginx, raise the timeouts so long chats aren't cut:

```yaml
nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
nginx.ingress.kubernetes.io/proxy-body-size: "100m"
```

---

## Your own proxy

Already run nginx? Point a site with https at Clopen and pass WebSockets through:

```nginx
server {
    listen 443 ssl;
    server_name clopen.example.com;
    # ssl_certificate …; ssl_certificate_key …;

    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:9141;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

With Caddy it is two lines:

```
clopen.example.com {
    reverse_proxy 127.0.0.1:9141
}
```

The `X-Forwarded-For` line tells Clopen each visitor's address, which sign-in limits and **Allowed addresses** (Settings → Sign-in & Devices) go by. If another proxy with a public address stands in front of yours, such as Cloudflare before nginx, set `CLOPEN_PROXY_HOPS=2` so Clopen looks past it, and make sure your server only accepts traffic from that proxy. With a single proxy that people on your own network or VPN also go through, set `CLOPEN_PROXY_HOPS=1` so they can't claim another address.

Clopen believes that line from any private address, since that is where a proxy usually is. If people can also reach Clopen's port without going through the proxy (a port published by Docker, a shared network), set `CLOPEN_TRUSTED_PROXIES` to the proxy's own address (all of them, if there are several), or don't publish the port: anyone else's claim is then ignored.

Keep Clopen on `localhost` (the default) behind a proxy on the same machine — then nothing but the proxy can reach it. [Tailscale](https://tailscale.com) works too: `tailscale serve --bg 9141` gives an https address only your devices can open.

---

## When something is wrong

Run `clopen doctor` (or open **Settings → Machine → Health**). It checks that Clopen runs, that its port is free, that other devices reach it over https, that the proxy passes WebSockets, the data folder and disk space, memory, the user it runs as, Chrome's libraries, updates, and whether it starts on its own — and says what to do for each.

| Problem | |
| --- | --- |
| The page says it needs https | Open it over https (above), or at `http://localhost:9141` on that computer |
| It loads, then never connects | The proxy doesn't pass WebSockets — see [Your own proxy](#your-own-proxy) |
| Forgot the password, lost the phone with your codes, or your address is no longer allowed | `clopen recover` |
| The setup code | `clopen logs` (or the container's log) |
| Port taken | `clopen --port 9142` |
