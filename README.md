# Fydblock Node.js Backend

This is the main API server for Fydblock. It connects to PostgreSQL and manages user authentication, dashboards, and communicates with the Python gridbots.

## Running in Production (Systemd)

This backend runs as a background service managed by `systemctl`. PM2 is **NO LONGER USED**.

### Check Status
To check if the backend is running properly:
```bash
sudo systemctl status fydblock-backend
```

### View Live Logs
To monitor API requests or view error logs (press `Ctrl+C` to exit):
```bash
sudo journalctl -u fydblock-backend -f
```

### Restart Backend
If you update `server.js` or any controllers, you must restart the service:
```bash
sudo systemctl restart fydblock-backend
```

### Start / Stop
```bash
sudo systemctl start fydblock-backend
sudo systemctl stop fydblock-backend
```

---

## Service Configuration File

If you ever need to recreate the background service, the file is located at `/etc/systemd/system/fydblock-backend.service`:

```ini
[Unit]
Description=Fydblock Node.js Backend
After=network.target

[Service]
User=root
WorkingDirectory=/root/Fydblock/backend
EnvironmentFile=/root/Fydblock/backend/.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
StandardOutput=syslog
StandardError=syslog
SyslogIdentifier=fydblock-backend

[Install]
WantedBy=multi-user.target
```

Whenever you modify that file, remember to run:
```bash
sudo systemctl daemon-reload
sudo systemctl restart fydblock-backend
```
