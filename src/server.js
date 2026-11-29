// Local server (npm start): the same routes as the Vercel function, from src/router.js.
import http from 'node:http';
import { route } from './router.js';
import { versionLabel } from './http.js';

const port = Number(process.env.PORT) || 3000;

http.createServer(route).listen(port, () => {
  console.log(`KarboSync ${versionLabel}: open http://localhost:${port}/ to pick invoices (sign in with an Odoo user)`);
});
