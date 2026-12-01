import fs from 'node:fs';
import path from 'node:path';

export const CABECERAS_SEGURIDAD = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
});

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Aplica cabeceras básicas de defensa en todas las respuestas HTTP
export function aplicarCabecerasSeguridad(res) {
  for (const [nombre, valor] of Object.entries(CABECERAS_SEGURIDAD)) {
    res.setHeader(nombre, valor);
  }
}

// Sirve un archivo estático desde dirCliente; mapea '/' a index.html y '/favicon.ico' a favicon.svg
export function servirArchivoEstatico(pathname, res, dirCliente) {
  let recurso = pathname;
  if (pathname === '/') {
    recurso = 'index.html';
  } else if (pathname === '/favicon.ico') {
    recurso = 'favicon.svg';
  }

  const raiz = path.resolve(dirCliente);
  const filePath = path.resolve(raiz, recurso.replace(/^\/+/, ''));
  if (!filePath.startsWith(raiz + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/html' });
    res.end('<h1>403 Prohibido</h1>');
    return;
  }

  const extname = String(path.extname(filePath)).toLowerCase();
  const contentType = MIME_TYPES[extname] || 'application/octet-stream';

  fs.readFile(filePath, (error, content) => {
    if (error) {
      if (error.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<h1>404 No encontrado</h1>');
      } else {
        res.writeHead(500);
        res.end(`Error del servidor: ${error.code}`);
      }
    } else {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    }
  });
}
