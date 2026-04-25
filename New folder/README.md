# QR-Based Multi-User Screen Sharing & Monitoring System

This project is a full-stack web app where:

- Admin opens a dashboard and QR page.
- Users scan one QR code to join.
- Each user gets an auto-generated `User ID`.
- Screen sharing starts only after explicit button click + browser permission.
- Admin monitors multiple user streams in a live grid (WebRTC + Socket.IO).

## Tech Stack

- Frontend: HTML, CSS, Vanilla JavaScript
- Backend: Node.js, Express
- Real-time signaling: Socket.IO
- Screen streaming: WebRTC
- QR generation: `qrcode` npm package

## Project Structure

```
project/
  server/
    server.js
  client/
    index.html
    join.html
    admin.html
    style.css
    script.js
    _redirects
  package.json
```

## Local Setup (Step-by-Step)

1. Install dependencies:

```bash
npm install
```

2. Start the app:

```bash
npm start
```

For auto-restart during development:

```bash
npm run dev
```

3. Open in browser:

- QR page: `http://localhost:3000/`
- Join page: `http://localhost:3000/join`
- Admin page: `http://localhost:3000/admin`

If users scan from another device (phone), open the QR page using your LAN IP instead of `localhost` (for example `http://192.168.1.20:3000/`) so the generated QR link is reachable.

## Functional Flow

1. Admin opens `/` and gets QR code.
2. User scans QR and lands on `/join`.
3. User auto-registers and receives generated `User ID`.
4. User clicks **Start Screen Sharing**.
5. Browser asks permission using `getDisplayMedia()`.
6. After permission, user sends WebRTC offer(s) to admin via Socket.IO signaling.
7. Admin receives live streams in gallery grid.

## Important Security & Browser Notes

- Screen sharing never starts automatically.
- User interaction is required by design.
- Browser permission prompt cannot and should not be bypassed.
- For production domains, use HTTPS (required by browser screen capture policies).

## Deployment Guide

### Option A: Render (Full Stack in One Service)

1. Push this project to GitHub.
2. Create a Render **Web Service** from the repo.
3. Set:
   - Build Command: `npm install`
   - Start Command: `npm start`
4. Deploy.
5. Open:
   - `https://your-render-service.onrender.com/`
   - `https://your-render-service.onrender.com/admin`

No extra configuration is needed in this mode.

### Option B: Railway (Full Stack in One Service)

1. Create a new Railway project from your repo.
2. Railway auto-detects Node app.
3. Ensure start command is `npm start`.
4. Deploy and use your Railway public URL for `/`, `/join`, `/admin`.

No extra configuration is needed in this mode.

### Option C: Netlify (Frontend) + Render/Railway (Backend)

Use this if you want static frontend on Netlify and signaling server on Render or Railway.

1. Deploy backend (`server/server.js`) on Render or Railway first.
2. In backend environment variables, set:
   - `CLIENT_ORIGIN=https://your-netlify-site.netlify.app`
3. Deploy frontend on Netlify:
   - Base directory: project root
   - Publish directory: `client`
   - `_redirects` is already included for `/join` and `/admin`.
4. Open your Netlify URL with the backend parameter once:
   - `https://your-netlify-site.netlify.app/?server=https://your-backend-url`
5. The app stores backend URL in browser storage and uses it for Socket.IO/API.
6. QR generated on Netlify will include that backend parameter for user join links.

## Optional Enhancements You Can Add Next

- Chat channel between admin and users
- Session/room management
- Reconnect recovery with persistent identity
- Recording streams on admin side (with consent)
- Authentication for admin access
