import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';

// Validez del enlace de confirmación de cuenta (RF-02)
export const VALIDEZ_TOKEN_MS = 24 * 60 * 60 * 1000;

// Límites de la contraseña: bcrypt solo tiene en cuenta los primeros 72 bytes,
// así que una contraseña más larga se truncaría sin avisar
export const MIN_CARACTERES_CONTRASENA = 6;
export const MAX_BYTES_CONTRASENA = 72;

// Error de negocio con un código estable que la capa API puede traducir a HTTP
function errorNegocio(codigo, mensaje) {
  const err = new Error(mensaje);
  err.codigo = codigo;
  return err;
}

// Solo se guarda el hash del token: si alguien lee la BD no puede confirmar cuentas ajenas
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function normalizarEmail(email) {
  if (typeof email !== 'string') {
    throw new Error('EMAIL_INVALIDO');
  }

  const emailNormalizado = email.trim().toLowerCase();
  const partes = emailNormalizado.split('@');
  if (
    partes.length !== 2 ||
    partes[0].length === 0 ||
    /\s/.test(emailNormalizado) ||
    !partes[1].includes('.') ||
    partes[1].startsWith('.') ||
    partes[1].endsWith('.')
  ) {
    throw new Error('EMAIL_INVALIDO');
  }

  return emailNormalizado;
}

// Se cuentan caracteres reales (no unidades UTF-16) para el mínimo y bytes UTF-8 para el máximo
export function validarContrasena(password) {
  if (typeof password !== 'string') {
    throw errorNegocio('CONTRASENA_INVALIDA', 'La contraseña no es válida.');
  }
  if ([...password].length < MIN_CARACTERES_CONTRASENA) {
    throw errorNegocio('CONTRASENA_INVALIDA', `La contraseña debe tener al menos ${MIN_CARACTERES_CONTRASENA} caracteres.`);
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_BYTES_CONTRASENA) {
    throw errorNegocio('CONTRASENA_INVALIDA', `La contraseña es demasiado larga (máximo ${MAX_BYTES_CONTRASENA} bytes; las tildes y los emojis ocupan más de uno).`);
  }
}

// Rol según ADMIN_EMAIL (decisión D-05): se aplica igual en registro local y en OAuth
function rolPara(emailNormalizado, rolPorDefecto = 'usuario') {
  const adminEmailConfig = process.env.ADMIN_EMAIL;
  return (adminEmailConfig && emailNormalizado === adminEmailConfig.trim().toLowerCase()) ? 'admin' : rolPorDefecto;
}

// Activo = confirmó su correo o entró con OAuth, y no está eliminado (apartado 4.2)
function esActivo(usuario) {
  return !!usuario && (usuario.estado === 'confirmado' || usuario.estado === 'oauth');
}

export class LogicaUsuarios {
  /**
   * @param dao            capa de acceso a datos
   * @param servicioCorreo objeto con enviarConfirmacion(email, token); se inyecta desde api.js
   * @param opciones.reloj función que devuelve la hora actual en ms (inyectable para pruebas)
   */
  constructor(dao, servicioCorreo, { reloj = () => Date.now() } = {}) {
    if (!servicioCorreo) {
      throw new Error('LogicaUsuarios necesita un servicio de correo');
    }
    this.dao = dao;
    this.correo = servicioCorreo;
    this.reloj = reloj;
  }

  // Genera un token nuevo y devuelve { token, campos } con lo que hay que guardar en BD
  generarTokenConfirmacion() {
    const token = crypto.randomBytes(32).toString('hex');
    return {
      token,
      campos: {
        tokenConfirmacionHash: hashToken(token),
        tokenConfirmacionExpira: this.reloj() + VALIDEZ_TOKEN_MS,
      },
    };
  }

  async registrarUsuario(email, password, rolParam = "usuario") {
    const emailNormalizado = normalizarEmail(email);
    validarContrasena(password);

    const existente = await this.dao.obtenerPorEmail(emailNormalizado);
    if (existente) {
      throw new Error("El usuario ya existe");
    }

    // Hash seguro de la contraseña (exigencia del apartado 5)
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // Si coincide con el email de administración configurado por variable de entorno, es admin
    const rol = rolPara(emailNormalizado, rolParam);

    const { token, campos } = this.generarTokenConfirmacion();
    const usuario = {
      email: emailNormalizado,
      passwordHash,
      rol,
      estado: "pendiente", // Pendiente hasta que abra el enlace del correo (RF-02)
      ...campos,
    };

    const guardado = await this.dao.guardar(usuario);

    try {
      await this.correo.enviarConfirmacion(emailNormalizado, token);
    } catch (err) {
      // Si no se puede enviar el correo, la cuenta no podría confirmarse nunca: se deshace el alta
      await this.dao.eliminar(emailNormalizado);
      console.log(`[LOG] Registro deshecho, fallo al enviar el correo a ${emailNormalizado}: ${err.message}`);
      throw errorNegocio('CORREO_NO_ENVIADO', 'No se pudo enviar el correo de confirmación. Inténtalo de nuevo más tarde.');
    }

    console.log(`[LOG] Usuario registrado con éxito: ${emailNormalizado} con rol [${rol}], correo de confirmación enviado`);
    return guardado;
  }

  async confirmarCuenta(token) {
    if (typeof token !== 'string' || token.length === 0) {
      throw errorNegocio('TOKEN_INVALIDO', 'El enlace de confirmación no es válido.');
    }

    const usuario = await this.dao.obtenerPorTokenConfirmacion(hashToken(token));
    if (!usuario) {
      console.log('[LOG] Intento de confirmación con un token inexistente');
      throw errorNegocio('TOKEN_INVALIDO', 'El enlace de confirmación no es válido.');
    }
    if (usuario.tokenConfirmacionExpira < this.reloj()) {
      console.log(`[LOG] Enlace de confirmación caducado para: ${usuario.email}`);
      throw errorNegocio('TOKEN_CADUCADO', 'El enlace de confirmación ha caducado. Solicita uno nuevo.');
    }

    await this.dao.actualizar(usuario.email, {
      estado: 'confirmado',
      tokenConfirmacionHash: null,
      tokenConfirmacionExpira: null,
    });
    console.log(`[LOG] Cuenta confirmada: ${usuario.email}`);
    return { email: usuario.email };
  }

  // Envía un enlace nuevo si la cuenta existe y sigue pendiente. No revela si el email existe.
  async reenviarConfirmacion(email) {
    const emailNormalizado = normalizarEmail(email);
    const usuario = await this.dao.obtenerPorEmail(emailNormalizado);
    if (!usuario || usuario.estado !== 'pendiente') {
      console.log(`[LOG] Reenvío de confirmación ignorado para: ${emailNormalizado}`);
      return;
    }

    const { token, campos } = this.generarTokenConfirmacion();
    await this.dao.actualizar(emailNormalizado, campos);
    try {
      await this.correo.enviarConfirmacion(emailNormalizado, token);
    } catch (err) {
      console.log(`[LOG] Fallo al reenviar el correo a ${emailNormalizado}: ${err.message}`);
      throw errorNegocio('CORREO_NO_ENVIADO', 'No se pudo enviar el correo de confirmación. Inténtalo de nuevo más tarde.');
    }
    console.log(`[LOG] Correo de confirmación reenviado a: ${emailNormalizado}`);
  }

  async loginUsuario(email, password) {
    const emailNormalizado = normalizarEmail(email);
    const usuario = await this.dao.obtenerPorEmail(emailNormalizado);
    
    if (!usuario) {
      console.log(`[LOG] Intento de login fallido - Usuario no encontrado: ${emailNormalizado}`);
      throw new Error("Credenciales inválidas");
    }
    if (usuario.estado === 'pendiente') {
      console.log(`[LOG] Intento de login fallido - email no verificado: ${emailNormalizado}`);
      throw errorNegocio('CUENTA_PENDIENTE', 'La cuenta está pendiente de confirmación. Revisa tu correo.');
    }
    
    if (!usuario.passwordHash) {
      console.log(`[LOG] Intento de login local en una cuenta creada con Google: ${emailNormalizado}`);
      throw errorNegocio('CUENTA_OAUTH', 'Esta cuenta se creó con Google. Usa el botón "Entrar con Google".');
    }

    const passwordValida = await bcrypt.compare(password ?? '', usuario.passwordHash);
    if (!passwordValida) {
      console.log(`[LOG] Intento de login fallido - Contraseña incorrecta para: ${emailNormalizado}`);
      throw new Error("Credenciales inválidas");
    }

    await this.asegurarRolAdmin(usuario);
    console.log(`[LOG] Login exitoso: ${emailNormalizado}`);
    return usuario;
  }

  /**
   * Inicio de sesión con un proveedor externo (RF-04). Recibe un email ya verificado por el
   * proveedor; la lógica no sabe cuál es ni cómo se habló con él.
   * - Si no existe: se crea con estado 'oauth' y sin contraseña.
   * - Si existe y estaba pendiente: se vincula y queda confirmada (decisión D-11).
   */
  async loginOAuth(email) {
    const emailNormalizado = normalizarEmail(email);
    const existente = await this.dao.obtenerPorEmail(emailNormalizado);

    if (!existente) {
      const usuario = {
        email: emailNormalizado,
        passwordHash: null,
        rol: rolPara(emailNormalizado),
        estado: 'oauth',
      };
      const guardado = await this.dao.guardar(usuario);
      console.log(`[LOG] Usuario creado mediante OAuth: ${emailNormalizado} con rol [${usuario.rol}]`);
      return guardado;
    }

    if (existente.estado === 'pendiente') {
      const cambios = { estado: 'confirmado', tokenConfirmacionHash: null, tokenConfirmacionExpira: null };
      await this.dao.actualizar(emailNormalizado, cambios);
      Object.assign(existente, cambios);
      console.log(`[LOG] Cuenta local vinculada con OAuth y confirmada: ${emailNormalizado}`);
    }

    await this.asegurarRolAdmin(existente);
    console.log(`[LOG] Login OAuth exitoso: ${emailNormalizado}`);
    return existente;
  }

  async listarUsuarios(usuarioActual) {
    this.exigirAdmin(usuarioActual, 'listado de usuarios');
    console.log(`[LOG] El administrador ${usuarioActual.email} ha listado los usuarios.`);
    const usuarios = await this.dao.obtenerTodos();
    // Solo datos públicos: nunca se devuelven hashes de contraseña ni de tokens
    return usuarios.map(u => ({ email: u.email, rol: u.rol, estado: u.estado, activo: esActivo(u) }));
  }

  async comprobarActivo(email) {
    const emailNormalizado = normalizarEmail(email);
    const u = await this.dao.obtenerPorEmail(emailNormalizado);
    return esActivo(u);
  }

  // RF-08: consulta de actividad, reservada al administrador
  async consultarActivo(usuarioActual, email) {
    this.exigirAdmin(usuarioActual, 'consulta de actividad');
    const emailNormalizado = normalizarEmail(email);
    const activo = await this.comprobarActivo(emailNormalizado);
    console.log(`[LOG] El administrador ${usuarioActual.email} consultó si ${emailNormalizado} está activo: ${activo}`);
    return { email: emailNormalizado, activo };
  }

  // RF-09 con borrado lógico (D-12): la cuenta queda 'eliminado' y deja de encontrarse por email
  async eliminarUsuario(emailSolicitante, emailTarget) {
    const solicitanteNormalizado = normalizarEmail(emailSolicitante);
    const emailTargetNormalizado = normalizarEmail(emailTarget);
    const solicitante = await this.dao.obtenerPorEmail(solicitanteNormalizado);
    if (!solicitante) {
      throw errorNegocio('NO_AUTENTICADO', 'Usuario solicitante no válido');
    }

    const esAdmin = solicitante.rol === 'admin';

    if (!esAdmin && solicitanteNormalizado !== emailTargetNormalizado) {
      console.log(`[LOG] El usuario ${solicitanteNormalizado} intentó eliminar a ${emailTargetNormalizado} sin permisos.`);
      throw errorNegocio('SIN_PERMISOS', 'No tienes permisos para eliminar este usuario');
    }

    const eliminado = await this.dao.actualizar(emailTargetNormalizado, {
      estado: 'eliminado',
      eliminadoEn: new Date(this.reloj()),
      tokenConfirmacionHash: null,
      tokenConfirmacionExpira: null,
    });
    if (!eliminado) {
      throw errorNegocio('USUARIO_NO_ENCONTRADO', 'El usuario no existe o ya estaba eliminado');
    }
    console.log(`[LOG] Usuario eliminado: ${emailTargetNormalizado} (por acción de ${solicitanteNormalizado})`);
    return true;
  }

  // Si la cuenta ya existía antes de configurar ADMIN_EMAIL, se promociona al iniciar sesión (D-05)
  async asegurarRolAdmin(usuario) {
    if (usuario.rol !== 'admin' && rolPara(usuario.email) === 'admin') {
      await this.dao.actualizar(usuario.email, { rol: 'admin' });
      usuario.rol = 'admin';
      console.log(`[LOG] ${usuario.email} promocionado a administrador (coincide con ADMIN_EMAIL)`);
    }
  }

  exigirAdmin(usuarioActual, accion) {
    if (!usuarioActual || usuarioActual.rol !== 'admin') {
      console.log(`[LOG] Acceso denegado a ${accion} para: ${usuarioActual?.email || 'anónimo'}`);
      throw errorNegocio('SIN_PERMISOS', 'Acceso denegado: Se requiere rol de administrador');
    }
  }
}
