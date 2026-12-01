import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CABECERAS_SEGURIDAD,
  aplicarCabecerasSeguridad,
  servirArchivoEstatico,
} from '../servidor/cabeceras.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIR_CLIENTE = path.resolve(__dirname, '../cliente');

function levantarServidorPrueba() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      aplicarCabecerasSeguridad(res);
      const { pathname } = new URL(req.url, 'http://127.0.0.1');
      if (pathname === '/api/ping') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      servirArchivoEstatico(pathname, res, DIR_CLIENTE);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function comprobarCabeceras(headers) {
  for (const [nombre, valor] of Object.entries(CABECERAS_SEGURIDAD)) {
    assert.equal(headers.get(nombre.toLowerCase()), valor);
  }
}

test('cabeceras: aplicarCabecerasSeguridad añade las tres cabeceras esperadas', () => {
  const registradas = new Map();
  const resSimulada = {
    setHeader(nombre, valor) {
      registradas.set(nombre, valor);
    },
  };

  aplicarCabecerasSeguridad(resSimulada);

  assert.equal(registradas.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(registradas.get('X-Frame-Options'), 'DENY');
  assert.equal(registradas.get('Referrer-Policy'), 'same-origin');
});

test('cabeceras: la portada sirve HTML con meta description, enlace a favicon y cabeceras de seguridad', async () => {
  const { server, baseUrl } = await levantarServidorPrueba();
  try {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html');
    comprobarCabeceras(res.headers);

    const html = await res.text();
    assert.match(html, /<meta\s+name="description"\s+content="[^"]+"/i);
    assert.match(html, /<link\s+rel="icon"[^>]+href="\/favicon\.svg"/i);
  } finally {
    server.close();
  }
});

test('cabeceras: /favicon.ico y /favicon.svg devuelven el icono SVG sin 404 y con cabeceras de seguridad', async () => {
  const { server, baseUrl } = await levantarServidorPrueba();
  try {
    for (const ruta of ['/favicon.ico', '/favicon.svg']) {
      const res = await fetch(`${baseUrl}${ruta}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/svg+xml');
      comprobarCabeceras(res.headers);

      const cuerpo = await res.text();
      assert.match(cuerpo, /<svg[\s>]/);
    }
  } finally {
    server.close();
  }
});

test('cabeceras: las respuestas de API y los 404 también incluyen las cabeceras de seguridad', async () => {
  const { server, baseUrl } = await levantarServidorPrueba();
  try {
    const resApi = await fetch(`${baseUrl}/api/ping`);
    assert.equal(resApi.status, 200);
    comprobarCabeceras(resApi.headers);

    const res404 = await fetch(`${baseUrl}/archivo-inexistente.js`);
    assert.equal(res404.status, 404);
    comprobarCabeceras(res404.headers);
  } finally {
    server.close();
  }
});

test('cabeceras: servirArchivoEstatico bloquea intentos de salir del directorio cliente', () => {
  let codigo = null;
  let cuerpo = '';
  const resSimulada = {
    writeHead(status) {
      codigo = status;
    },
    end(texto) {
      cuerpo = texto;
    },
  };

  servirArchivoEstatico('/../package.json', resSimulada, DIR_CLIENTE);

  assert.equal(codigo, 403);
  assert.match(cuerpo, /403/);
});
