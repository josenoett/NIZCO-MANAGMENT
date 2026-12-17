        // ================================================================================
        // HORAS FACTURADAS Y BONO SEMANAL DE PRODUCTIVIDAD
        // Cada concepto de mano de obra lleva sus horas (Chilton / estimación), separadas del
        // precio. Las horas cuentan para el mecánico en la semana en que la orden se ENTREGA.
        // - Con apoyo: se reparten (por defecto 70% asignado / 30% apoyo).
        // - Retrabajos / garantías: no suman horas; sus horas se RESTAN al mecánico de la orden original.
        // - Horas presentes: L-V 8 h, sábado 6 h = 46 h, menos faltas, permisos, vacaciones,
        //   incapacidades y retardos registrados en Asistencia. La meta se ajusta en proporción.
        // - Conceptos de mano de obra sin horas capturadas: se estiman con importe ÷ tarifa y se marcan.
        // Configuración en configuracion_erp, clave 'bono_productividad'.
        // ================================================================================
        const Horas_Engine = {
            config: {
                tarifa_hora: 650,
                pct_principal: 70,
                meta_horas: null,       // null = solo medir, sin bono
                monto_bono: null,
                meta2_horas: null,      // segundo escalón (opcional): bono adicional al superarlo
                monto_bono2: null,
                horas_lv: 8,
                horas_sabado: 6,
                restar_retrabajos: true
            },
            _configCargada: false,
            entregas: [],              // [{ orden_id, fecha }]
            extrasOrdenes: {},         // id → { apoyo_nombre, es_retrabajo, retrabajo_de }
            sqlInstalado: true,
            semanaSel: null,           // lunes (Date) de la semana mostrada

            TIPOS_AUSENCIA: ['falta_injustificada', 'falta_justificada', 'permiso', 'vacaciones', 'incapacidad'],

            // ------------------------------------------------------------------
            // Utilidades puras (probadas en el auto-diagnóstico)
            // ------------------------------------------------------------------
            r2(n) { return Math.round((Number(n) || 0) * 100) / 100; },

            horasSemanaBase(cfg = this.config) {
                return cfg.horas_lv * 5 + cfg.horas_sabado;
            },

            horasDelDia(fechaStr, cfg = this.config) {
                const d = Utils.parseFechaLocal(String(fechaStr).split('T')[0]);
                const dia = d.getDay();
                if (dia === 0) return 0;
                return dia === 6 ? cfg.horas_sabado : cfg.horas_lv;
            },

            // Horas de un concepto: las capturadas; si no hay, estimadas con importe ÷ tarifa
            horasConcepto(c, tarifa = this.config.tarifa_hora) {
                if (!c || c.categoria !== 'mano-obra') return { horas: 0, estimado: false };
                const h = parseFloat(c.horas);
                if (!isNaN(h) && c.horas !== '' && c.horas !== null) return { horas: this.r2(Math.max(0, h)), estimado: false };
                const importe = (Number(c.cantidad) || 0) * (Number(c.precio) || 0);
                if (importe > 0 && tarifa > 0) return { horas: this.r2(importe / tarifa), estimado: true };
                return { horas: 0, estimado: false };
            },

            horasOrden(orden, tarifa = this.config.tarifa_hora) {
                let conceptos = orden.conceptos;
                if (typeof conceptos === 'string') { try { conceptos = JSON.parse(conceptos || '[]'); } catch (_) { conceptos = []; } }
                let horas = 0, estimado = false;
                (conceptos || []).forEach(c => {
                    const r = this.horasConcepto(c, tarifa);
                    horas += r.horas;
                    if (r.estimado && r.horas > 0) estimado = true;
                });
                return { horas: this.r2(horas), estimado };
            },

            // Horas de ausencia de una persona en la semana (lunes..sábado) según Asistencia
            horasAusencia(personalId, lunes, incidencias, cfg = this.config) {
                const ini = this._iso(lunes);
                const fin = this._iso(new Date(lunes.getFullYear(), lunes.getMonth(), lunes.getDate() + 5));
                let horas = 0;
                (incidencias || []).forEach(i => {
                    if (String(i.personal_id) !== String(personalId)) return;
                    const f = String(i.fecha).split('T')[0];
                    if (f < ini || f > fin) return;
                    if (i.tipo === 'retardo') {
                        horas += (Number(i.minutos) || 0) / 60;
                    } else if (this.TIPOS_AUSENCIA.includes(i.tipo)) {
                        const frac = i.fraccion_dia === null || i.fraccion_dia === undefined ? 1 : Number(i.fraccion_dia);
                        const delDia = this.horasDelDia(f, cfg);
                        if (i.tipo === 'permiso' && !isNaN(frac) && frac < 1) {
                            // Asistencia guarda los permisos por horas como fracción de una jornada de 8 h
                            horas += Math.min(delDia, frac * cfg.horas_lv);
                        } else {
                            horas += delDia * (isNaN(frac) ? 1 : frac);
                        }
                    }
                });
                return this.r2(Math.min(horas, this.horasSemanaBase(cfg)));
            },

            /**
             * Calcula las horas de la semana por mecánico.
             * ordenes: [{ id, tecnico_asignado, conceptos, apoyo_nombre, es_retrabajo, retrabajo_de }]
             * entregas: [{ orden_id, fecha }] — órdenes entregadas en la semana
             * mecanicos: [{ id, nombre }]
             */
            calcularSemana({ ordenes, entregas, mecanicos, incidencias, lunes, cfg = this.config }) {
                const porId = {};
                (ordenes || []).forEach(o => { porId[String(o.id)] = o; });
                const norm = s => String(s || '').trim().toLowerCase();
                const filas = {};
                const fila = nombre => {
                    const k = norm(nombre);
                    if (!filas[k]) filas[k] = { nombre, horas: 0, horasPropias: 0, horasApoyo: 0, horasRetrabajo: 0, ordenes: [], estimadas: 0 };
                    return filas[k];
                };
                (mecanicos || []).forEach(m => fila(m.nombre).personal_id = m.id);
                const esMecanico = nombre => (mecanicos || []).some(m => norm(m.nombre) === norm(nombre));
                const pct = Math.min(100, Math.max(0, Number(cfg.pct_principal) || 0)) / 100;

                const vistas = new Set();
                (entregas || []).forEach(e => {
                    const id = String(e.orden_id);
                    if (vistas.has(id)) return;
                    vistas.add(id);
                    const o = porId[id];
                    if (!o) return;
                    const { horas, estimado } = this.horasOrden(o, cfg.tarifa_hora);

                    if (o.es_retrabajo) {
                        // No suma a nadie; resta al mecánico de la orden original
                        const orig = o.retrabajo_de ? porId[String(o.retrabajo_de)] : null;
                        if (cfg.restar_retrabajos && orig && orig.tecnico_asignado && esMecanico(orig.tecnico_asignado) && horas > 0) {
                            const f = fila(orig.tecnico_asignado);
                            f.horasRetrabajo += horas;
                            f.ordenes.push({ id: o.id, horas: -horas, nota: `Retrabajo de #${orig.id}`, estimado });
                        }
                        return;
                    }
                    if (horas <= 0) return;
                    const principal = o.tecnico_asignado && o.tecnico_asignado !== 'Sin Asignar' ? o.tecnico_asignado : null;
                    const apoyo = o.apoyo_nombre && norm(o.apoyo_nombre) !== norm(principal) ? o.apoyo_nombre : null;
                    const hPrincipal = apoyo ? horas * pct : horas;
                    const hApoyo = apoyo ? horas - hPrincipal : 0;
                    if (principal) {
                        const f = fila(principal);
                        f.horasPropias += hPrincipal;
                        if (estimado) f.estimadas += 1;
                        f.ordenes.push({ id: o.id, horas: this.r2(hPrincipal), nota: apoyo ? `con apoyo de ${apoyo}` : '', estimado });
                    }
                    if (apoyo && esMecanico(apoyo)) {
                        const f = fila(apoyo);
                        f.horasApoyo += hApoyo;
                        f.ordenes.push({ id: o.id, horas: this.r2(hApoyo), nota: `apoyo a ${principal || 'sin asignar'}`, estimado });
                    }
                });

                const base = this.horasSemanaBase(cfg);
                return Object.values(filas)
                    .filter(f => f.personal_id !== undefined || f.ordenes.length)
                    .map(f => {
                        f.horasPropias = this.r2(f.horasPropias);
                        f.horasApoyo = this.r2(f.horasApoyo);
                        f.horasRetrabajo = this.r2(f.horasRetrabajo);
                        f.horas = this.r2(f.horasPropias + f.horasApoyo - f.horasRetrabajo);
                        f.ausencia = f.personal_id !== undefined ? this.horasAusencia(f.personal_id, lunes, incidencias, cfg) : 0;
                        f.presentes = this.r2(base - f.ausencia);
                        f.eficiencia = f.presentes > 0 ? Math.round(f.horas / f.presentes * 100) : 0;
                        f.metaAjustada = cfg.meta_horas ? this.r2(cfg.meta_horas * f.presentes / base) : null;
                        f.cumple = f.metaAjustada !== null ? f.horas >= f.metaAjustada : null;
                        const meta2Valida = cfg.meta_horas && cfg.meta2_horas && cfg.meta2_horas > cfg.meta_horas;
                        f.metaAjustada2 = meta2Valida ? this.r2(cfg.meta2_horas * f.presentes / base) : null;
                        f.cumple2 = f.metaAjustada2 !== null ? f.horas >= f.metaAjustada2 : null;
                        f.nivel = f.cumple2 ? 2 : (f.cumple ? 1 : 0);
                        f.bono = (f.cumple && cfg.monto_bono ? Number(cfg.monto_bono) : 0)
                               + (f.cumple2 && cfg.monto_bono2 ? Number(cfg.monto_bono2) : 0);
                        return f;
                    })
                    .sort((a, b) => b.horas - a.horas);
            },

            _iso(d) {
                const pad = n => String(n).padStart(2, '0');
                return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
            },

            lunesDe(fecha = new Date()) {
                const d = new Date(fecha);
                d.setHours(0, 0, 0, 0);
                const dia = d.getDay();
                d.setDate(d.getDate() - (dia === 0 ? 6 : dia - 1));
                return d;
            },

            // ------------------------------------------------------------------
            // Datos
            // ------------------------------------------------------------------
            async loadConfig() {
                if (this._configCargada || !supabaseClient) return;
                try {
                    const { data } = await supabaseClient.from('configuracion_erp').select('valor').eq('clave', 'bono_productividad').maybeSingle();
                    if (data && data.valor) this.config = { ...this.config, ...data.valor };
                } catch (_) { /* se usan valores por defecto */ }
                this._configCargada = true;
            },

            saveConfig() {
                const num = (id, entero = false) => {
                    const v = document.getElementById(id)?.value;
                    if (v === '' || v === undefined) return null;
                    const n = entero ? parseInt(v, 10) : parseFloat(v);
                    return isNaN(n) ? null : n;
                };
                this.config = {
                    ...this.config,
                    tarifa_hora: num('horas-cfg-tarifa') || 650,
                    pct_principal: Math.min(100, Math.max(0, num('horas-cfg-pct', true) ?? 70)),
                    meta_horas: num('horas-cfg-meta'),
                    monto_bono: num('horas-cfg-bono'),
                    meta2_horas: num('horas-cfg-meta2'),
                    monto_bono2: num('horas-cfg-bono2'),
                    restar_retrabajos: !!document.getElementById('horas-cfg-retrabajos')?.checked
                };
                if (!this._saveDebounced) this._saveDebounced = Utils.debounce(() => API_Service.saveConfigValue('bono_productividad', this.config), 600);
                this._saveDebounced();
                this.render();
            },

            async fetchSemana(lunes) {
                const desde = new Date(lunes);
                const hasta = new Date(lunes.getFullYear(), lunes.getMonth(), lunes.getDate() + 7);
                this.entregas = [];
                this.extrasOrdenes = {};
                this.sqlInstalado = true;

                // 1) Entregas registradas por el historial (sql/011)
                const { data: hist, error } = await supabaseClient
                    .from('orden_estados_historial')
                    .select('orden_id, fecha')
                    .eq('estado_nuevo', 'Entregado')
                    .gte('fecha', desde.toISOString())
                    .lt('fecha', hasta.toISOString());
                if (error) this.sqlInstalado = false;

                // Primera entrega de cada orden. Si una orden se "entregó" antes de esta semana y se
                // reabrió, el historial de esa entrega anterior queda fuera del rango y no se duplica.
                const delHistorial = new Set();
                (hist || []).forEach(h => {
                    if (!delHistorial.has(String(h.orden_id))) { delHistorial.add(String(h.orden_id)); this.entregas.push({ orden_id: h.orden_id, fecha: h.fecha }); }
                });

                // 2) Respaldo: órdenes entregadas con fecha de salida en la semana que no estén en el historial
                //    (entregas anteriores a instalar sql/011, o marcadas sin pasar por el tablero)
                (State.orders || []).forEach(o => {
                    if (o.estado !== 'Entregado' || !o.fecha_egreso || delHistorial.has(String(o.id))) return;
                    const f = new Date(o.fecha_egreso);
                    if (f >= desde && f < hasta) this.entregas.push({ orden_id: o.id, fecha: o.fecha_egreso });
                });
                // Las del historial ya no cuentan si después se cancelaron
                this.entregas = this.entregas.filter(e => {
                    const o = (State.orders || []).find(x => String(x.id) === String(e.orden_id));
                    return o && o.estado !== 'Cancelada';
                });

                // 3) Apoyo y retrabajo de esas órdenes (y de las originales de los retrabajos)
                if (this.sqlInstalado && this.entregas.length) {
                    const ids = this.entregas.map(e => Number(e.orden_id));
                    const { data: ex } = await supabaseClient
                        .from('ordenes_trabajo')
                        .select('id, apoyo_nombre, es_retrabajo, retrabajo_de')
                        .in('id', ids);
                    (ex || []).forEach(r => { this.extrasOrdenes[String(r.id)] = r; });
                }
            },

            async load() {
                if (!supabaseClient) return;
                await this.loadConfig();
                if (!this.semanaSel) this.semanaSel = this.lunesDe(new Date());
                this.populateSemanas();
                this.pintarConfig();
                await Promise.all([API_Service.fetchOrders(), API_Service.fetchPersonal()]);
                if (typeof Attendance_Engine !== 'undefined') await Attendance_Engine.fetchAll(false, true);
                await this.fetchSemana(this.semanaSel);
                this.render();
            },

            async cambiarSemana(valor) {
                this.semanaSel = Utils.parseFechaLocal(valor);
                await this.fetchSemana(this.semanaSel);
                this.render();
            },

            // ------------------------------------------------------------------
            // Render
            // ------------------------------------------------------------------
            populateSemanas() {
                const sel = document.getElementById('horas-semana');
                if (!sel) return;
                const actual = this.lunesDe(new Date());
                const opts = [];
                for (let i = 0; i < 12; i++) {
                    const l = new Date(actual.getFullYear(), actual.getMonth(), actual.getDate() - 7 * i);
                    const s = new Date(l.getFullYear(), l.getMonth(), l.getDate() + 5);
                    const f = d => d.toLocaleDateString('es-MX', { day: '2-digit', month: 'short' });
                    opts.push(`<option value="${this._iso(l)}">${i === 0 ? 'Esta semana' : i === 1 ? 'Semana pasada' : 'Semana'} · ${f(l)} – ${f(s)}</option>`);
                }
                sel.innerHTML = opts.join('');
                sel.value = this._iso(this.semanaSel);
            },

            pintarConfig() {
                const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
                set('horas-cfg-tarifa', this.config.tarifa_hora);
                set('horas-cfg-pct', this.config.pct_principal);
                set('horas-cfg-meta', this.config.meta_horas);
                set('horas-cfg-bono', this.config.monto_bono);
                set('horas-cfg-meta2', this.config.meta2_horas);
                set('horas-cfg-bono2', this.config.monto_bono2);
                const chk = document.getElementById('horas-cfg-retrabajos');
                if (chk) chk.checked = this.config.restar_retrabajos !== false;
                const base = document.getElementById('horas-base-semana');
                if (base) base.innerText = `${this.horasSemanaBase()} h`;
            },

            render() {
                const tbody = document.getElementById('horas-tbody');
                if (!tbody || !this.semanaSel) return;
                const esc = Utils.escapeHtml;

                const ordenes = (State.orders || []).map(o => ({ ...o, ...(this.extrasOrdenes[String(o.id)] || {}) }));
                const mecanicos = (State.personal || [])
                    .filter(p => p.rol && p.rol.includes('Mecánico') && (!p.fecha_egreso || Utils.parseFechaLocal(p.fecha_egreso) >= this.semanaSel))
                    .map(p => ({ id: p.id, nombre: p.nombre }));
                const incidencias = (typeof Attendance_Engine !== 'undefined' && Attendance_Engine.incidencias) || [];
                const filas = this.calcularSemana({ ordenes, entregas: this.entregas, mecanicos, incidencias, lunes: this.semanaSel });

                const aviso = document.getElementById('horas-aviso-sql');
                if (aviso) aviso.classList.toggle('hidden', this.sqlInstalado);
                const modo = document.getElementById('horas-modo');
                if (modo) {
                    const c = this.config;
                    const m2Invalida = c.meta2_horas && c.meta_horas && c.meta2_horas <= c.meta_horas;
                    modo.innerHTML = c.meta_horas
                        ? `Meta 1: <b>${c.meta_horas} h</b>${c.monto_bono ? ` → ${Utils.formatter.format(c.monto_bono)}` : ''}`
                          + (c.meta2_horas && !m2Invalida ? ` · Meta 2: <b>${c.meta2_horas} h</b>${c.monto_bono2 ? ` → ${Utils.formatter.format(c.monto_bono2)} adicionales` : ''}` : '')
                          + ` · por semana completa (${this.horasSemanaBase()} h presentes; se ajusta si hubo ausencias)`
                          + (m2Invalida ? ' <span class="text-rose-600 font-bold">· La meta 2 debe ser mayor que la meta 1.</span>' : '')
                        : 'Modo medición: aún no hay meta. Mide 3 o 4 semanas y pon la meta un poco arriba del promedio.';
                }

                if (!filas.length) {
                    tbody.innerHTML = '<tr><td colspan="8" class="py-6 text-center text-slate-400">No hay mecánicos ni entregas en esta semana.</td></tr>';
                    document.getElementById('horas-total-bonos').innerText = Utils.formatter.format(0);
                    return;
                }

                tbody.innerHTML = filas.map((f, i) => {
                    const bonoTxt = f.bono ? ' · ' + Utils.formatter.format(f.bono) : '';
                    let estado;
                    if (f.cumple === null) estado = '<span class="text-slate-400">—</span>';
                    else if (f.nivel === 2) estado = `<span class="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-300 font-bold whitespace-nowrap">🏆 Meta 2${bonoTxt}</span>`;
                    else if (f.nivel === 1) estado = `<span class="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold whitespace-nowrap">✅ Meta 1${bonoTxt}</span>`
                        + (f.metaAjustada2 !== null ? `<span class="block text-[10px] text-slate-400 mt-1">Faltan ${this.r2(f.metaAjustada2 - f.horas)} h para meta 2</span>` : '');
                    else estado = `<span class="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 font-bold whitespace-nowrap">Faltan ${this.r2(f.metaAjustada - f.horas)} h</span>`;
                    const detalle = f.ordenes.length
                        ? f.ordenes.map(o => `<span class="inline-block mr-3 ${o.horas < 0 ? 'text-rose-600' : ''}">#${Number(o.id)}: <b>${o.horas} h</b>${o.estimado ? '*' : ''}${o.nota ? ` <span class="text-slate-400">(${esc(o.nota)})</span>` : ''}</span>`).join('')
                        : '<span class="text-slate-400">Sin órdenes entregadas</span>';
                    return `
                        <tr class="align-top">
                            <td class="py-3 px-3 font-bold text-slate-800">${esc(f.nombre)}${f.personal_id === undefined ? ' <span class="text-[10px] text-slate-400 font-normal">(no activo)</span>' : ''}</td>
                            <td class="py-3 px-3 text-right font-black text-slate-900">${f.horas} h
                                ${(f.horasApoyo || f.horasRetrabajo) ? `<span class="block text-[10px] font-normal text-slate-400">${f.horasPropias} propias${f.horasApoyo ? ` + ${f.horasApoyo} apoyo` : ''}${f.horasRetrabajo ? ` − ${f.horasRetrabajo} retrabajo` : ''}</span>` : ''}
                            </td>
                            <td class="py-3 px-3 text-right">${f.presentes} h${f.ausencia ? `<span class="block text-[10px] text-amber-600">−${f.ausencia} h ausencia</span>` : ''}</td>
                            <td class="py-3 px-3 text-right font-bold ${f.eficiencia >= 80 ? 'text-emerald-600' : f.eficiencia >= 60 ? 'text-slate-700' : 'text-rose-600'}">${f.eficiencia}%</td>
                            <td class="py-3 px-3 text-right whitespace-nowrap">${f.metaAjustada !== null ? f.metaAjustada + ' h' : '—'}${f.metaAjustada2 !== null ? `<span class="block text-[10px] text-slate-400">meta 2: ${f.metaAjustada2} h</span>` : ''}</td>
                            <td class="py-3 px-3 text-center">${estado}</td>
                            <td class="py-3 px-3 text-center"><button onclick="document.getElementById('horas-det-${i}').classList.toggle('hidden')" class="text-blue-600 font-bold hover:underline">${f.ordenes.length} orden(es)</button></td>
                        </tr>
                        <tr id="horas-det-${i}" class="hidden"><td colspan="7" class="px-3 pb-3 text-[11px] text-slate-600">${detalle}${f.estimadas ? `<span class="block mt-1 text-amber-600">* ${f.estimadas} orden(es) sin horas capturadas: se estimaron con importe ÷ ${Utils.formatter.format(this.config.tarifa_hora)}.</span>` : ''}</td></tr>`;
                }).join('');

                const total = filas.reduce((a, f) => a + f.bono, 0);
                document.getElementById('horas-total-bonos').innerText = Utils.formatter.format(total);
            },

            // ------------------------------------------------------------------
            // Auto-diagnóstico
            // ------------------------------------------------------------------
            runSelfTest() {
                const results = [];
                const check = (label, actual, expected) => results.push({ label, actual, expected, ok: actual === expected, raw: true });
                const cfg = { tarifa_hora: 650, pct_principal: 70, meta_horas: 30, monto_bono: 500, meta2_horas: 35, monto_bono2: 500, horas_lv: 8, horas_sabado: 6, restar_retrabajos: true };

                check('Horas: semana completa = 46 h (L-V 8 h, sábado 6 h)', this.horasSemanaBase(cfg), 46);
                check('Horas: concepto con 2.5 h capturadas = 2.5 h aunque el precio cambie',
                    this.horasConcepto({ categoria: 'mano-obra', cantidad: 1, precio: 999, horas: 2.5 }, 650).horas, 2.5);
                check('Horas: concepto sin horas de $1,300 se estima en 2 h',
                    this.horasConcepto({ categoria: 'mano-obra', cantidad: 1, precio: 1300 }, 650).horas, 2);
                check('Horas: las refacciones no suman horas',
                    this.horasConcepto({ categoria: 'refacciones', cantidad: 1, precio: 5000, horas: 3 }, 650).horas, 0);

                const lunes = new Date(2026, 11, 14);
                const incid = [
                    { personal_id: 2, fecha: '2026-12-15', tipo: 'falta_injustificada', fraccion_dia: 1 },   // martes 8 h
                    { personal_id: 2, fecha: '2026-12-19', tipo: 'permiso', fraccion_dia: 0.25 },           // sábado, permiso de 2 h
                    { personal_id: 2, fecha: '2026-12-16', tipo: 'retardo', minutos: 30 },                  // 0.5 h
                    { personal_id: 2, fecha: '2026-12-21', tipo: 'falta_injustificada', fraccion_dia: 1 }   // otra semana
                ];
                check('Horas: ausencias de la semana (falta 8 h + permiso 2 h + retardo 0.5 h) = 10.5 h',
                    this.horasAusencia(2, lunes, incid, cfg), 10.5);
                check('Horas: falta de sábado = 6 h', this.horasAusencia(2, lunes, [{ personal_id: 2, fecha: '2026-12-19', tipo: 'falta_justificada', fraccion_dia: 1 }], cfg), 6);

                const ordenes = [
                    { id: 1, tecnico_asignado: 'Moisés', conceptos: [{ categoria: 'mano-obra', cantidad: 1, precio: 1300, horas: 10 }] },
                    { id: 2, tecnico_asignado: 'Marco', apoyo_nombre: 'Moisés', conceptos: [{ categoria: 'mano-obra', cantidad: 1, precio: 6500, horas: 10 }, { categoria: 'refacciones', cantidad: 1, precio: 3000 }] },
                    { id: 3, tecnico_asignado: 'Marco', apoyo_nombre: 'José (Socio)', conceptos: [{ categoria: 'mano-obra', cantidad: 1, precio: 1950 }] },
                    { id: 4, tecnico_asignado: 'Moisés', es_retrabajo: true, retrabajo_de: 9, conceptos: [{ categoria: 'mano-obra', cantidad: 1, precio: 0, horas: 2 }] },
                    { id: 9, tecnico_asignado: 'Marco', conceptos: [] },
                    { id: 5, tecnico_asignado: 'Marco', conceptos: [{ categoria: 'mano-obra', cantidad: 1, precio: 650, horas: 50 }] }
                ];
                const entregas = [{ orden_id: 1 }, { orden_id: 2 }, { orden_id: 3 }, { orden_id: 4 }, { orden_id: 2 }];
                const mecanicos = [{ id: 2, nombre: 'Moisés' }, { id: 3, nombre: 'Marco' }];
                const filas = this.calcularSemana({ ordenes, entregas, mecanicos, incidencias: incid, lunes, cfg });
                const moi = filas.find(f => f.nombre === 'Moisés') || {};
                const mar = filas.find(f => f.nombre === 'Marco') || {};

                // Moisés: 10 propias + 3 de apoyo (30% de 10); su retrabajo (#4) no suma
                check('Horas: Moisés = 10 h propias + 3 h de apoyo = 13 h', moi.horas, 13);
                // Marco: 7 (70% de #2) + 1.95→ #3 estimada 3 h completas (apoyo no es mecánico, el 70% es suyo = 2.1) − 2 h retrabajo de #9
                check('Horas: Marco = 7 h + 2.1 h − 2 h de retrabajo = 7.1 h', mar.horas, 7.1);
                check('Horas: la orden repetida en entregas no se cuenta dos veces', mar.ordenes.filter(o => o.id === 2).length, 1);
                check('Horas: presentes de Moisés con 10.5 h de ausencia = 35.5 h', moi.presentes, 35.5);
                check('Horas: meta ajustada de Moisés = 30 × 35.5 ÷ 46 = 23.15 h', moi.metaAjustada, 23.15);
                check('Horas: Marco con semana completa no cumple 30 h (sin bono)', mar.bono, 0);
                check('Horas: orden con horas estimadas queda marcada', mar.estimadas, 1);

                // Escalones del bono (semana completa: meta 1 = 30 h, meta 2 = 35 h)
                const esc = horas => this.calcularSemana({
                    ordenes: [{ id: 50, tecnico_asignado: 'Marco', conceptos: [{ categoria: 'mano-obra', cantidad: 1, precio: 0, horas }] }],
                    entregas: [{ orden_id: 50 }], mecanicos: [{ id: 3, nombre: 'Marco' }], incidencias: [], lunes, cfg
                })[0];
                check('Bono: 29.5 h = sin bono', esc(29.5).bono, 0);
                check('Bono: 30 h = meta 1 ($500)', esc(30).bono, 500);
                check('Bono: 34.9 h = meta 1 ($500)', esc(34.9).bono, 500);
                check('Bono: 35 h = meta 2 ($1,000)', esc(35).bono, 1000);
                check('Bono: con falta de 8 h, meta 2 ajustada = 35 × 38 ÷ 46 = 28.91 h', this.calcularSemana({
                    ordenes: [{ id: 50, tecnico_asignado: 'Marco', conceptos: [{ categoria: 'mano-obra', cantidad: 1, precio: 0, horas: 29 }] }],
                    entregas: [{ orden_id: 50 }], mecanicos: [{ id: 3, nombre: 'Marco' }],
                    incidencias: [{ personal_id: 3, fecha: '2026-12-15', tipo: 'falta_justificada', fraccion_dia: 1 }], lunes, cfg
                })[0].metaAjustada2, 28.91);
                check('Bono: meta 2 menor o igual que meta 1 se ignora', this.calcularSemana({
                    ordenes: [{ id: 50, tecnico_asignado: 'Marco', conceptos: [{ categoria: 'mano-obra', cantidad: 1, precio: 0, horas: 40 }] }],
                    entregas: [{ orden_id: 50 }], mecanicos: [{ id: 3, nombre: 'Marco' }], incidencias: [], lunes,
                    cfg: { ...cfg, meta2_horas: 25 }
                })[0].bono, 500);
                return results;
            }
        };
