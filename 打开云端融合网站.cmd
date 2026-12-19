@echo off
start "R2 Cloud" ssh.exe -N -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o ServerAliveInterval=30 -i "%USERPROFILE%\.ssh\ws_monitor_ed25519" -L 127.0.0.1:15381:127.0.0.1:13381 wsmon@43.142.52.47
timeout /t 3 /nobreak >nul
start "" http://127.0.0.1:15381/
