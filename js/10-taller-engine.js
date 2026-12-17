        // ================================================================================
        // TABLERO DEL TALLER
        // Muestra cada vehículo como tarjeta en la columna de su estado, con mecánico, estación,
        // prioridad, fecha prometida y el tiempo que lleva en la etapa. Se mueven arrastrando
        // (o con los botones ◀ ▶ en celular). Cada cambio de estado lo guarda Supabase en
        // orden_estados_historial (trigger de sql/011), de ahí salen las métricas de tiempos.
        // Si sql/011 aún no se corre, el tablero funciona solo con el estado (sin estación,
        // prioridad ni métricas) y muestra un aviso.
        // ================================================================================
        const Taller_Engine = {
            instalado: true,
            extras: {},            // id → { estacion, prioridad, fecha_promesa, apoyo_user_id, apoyo_nombre, estado_desde, falla_reportada }
            historial: [],
            miUserId: null,
            editandoId: null,
            _timer: null,
            _cargando: false,

            NUM_ESTACIONES: 5,
            DIAS_SIN_MOVIMIENTO: 45,        // órdenes abiertas sin moverse en más días se ocultan (pendientes de cerrar)
            mostrarAntiguas: false,
            ocultasAntiguas: 0,

            ETAPAS: [
                { estado: 'Recepcionado',           titulo: 'Recibido',               alertaH: 4,    head: 'bg-blue-50 text-blue-800 border-blue-200',       chip: 'bg-blue-50 text-blue-700 border-blue-200' },
                { estado: 'En Diagnóstico',         titulo: 'En diagnóstico',         alertaH: 8,    head: 'bg-purple-50 text-purple-800 border-purple-200', chip: 'bg-purple-50 text-purple-700 border-purple-200' },
                { estado: 'Esperando Autorización', titulo: 'Esperando autorización', alertaH: 24,   head: 'bg-cyan-50 text-cyan-800 border-cyan-200',       chip: 'bg-cyan-50 text-cyan-700 border-cyan-200' },
                { estado: 'Esperando Refacciones',  titulo: 'Esperando refacciones',  alertaH: 24,   head: 'bg-amber-50 text-amber-800 border-amber-200',    chip: 'bg-amber-50 text-amber-700 border-amber-200' },
                { estado: 'En reparación',          titulo: 'En reparación',          alertaH: 48,   head: 'bg-indigo-50 text-indigo-800 border-indigo-200', chip: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
                { estado: 'Control de Calidad',     titulo: 'Prueba / calidad',       alertaH: 8,    head: 'bg-pink-50 text-pink-800 border-pink-200',       chip: 'bg-pink-50 text-pink-700 border-pink-200' },
                { estado: 'Terminado',              titulo: 'Listo para entrega',     alertaH: 48,   head: 'bg-emerald-50 text-emerald-800 border-emerald-200', chip: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
                { estado: 'Entregado',              titulo: 'Entregados hoy',         alertaH: null, head: 'bg-slate-100 text-slate-600 border-slate-200',   chip: 'bg-slate-100 text-slate-600 border-slate-300' }
            ],

            PRIORIDAD_ORDEN: { 'Urgente': 0, 'Alta': 1, 'Normal': 2 },
            PRIORIDAD_CLS: {
                'Urgente': 'bg-rose-600 text-white border-rose-600',
                'Alta': 'bg-orange-100 text-orange-800 border-orange-300',
                'Normal': 'bg-slate-50 text-slate-500 border-slate-200'
            },

            esMecanico() {
                return State.currentRole === 'Mecánico' || State.currentRole === 'Mecánico Specialist';
            },

            // ------------------------------------------------------------------
            // Utilidades puras (probadas en el auto-diagnóstico)
            // ------------------------------------------------------------------
            horasEntre(desde, hasta) {
                const a = new Date(desde).getTime(), b = new Date(hasta).getTime();
                if (isNaN(a) || isNaN(b)) return 0;
                return Math.max(0, (b - a) / 3600000);
            },

            formatoDuracion(horas) {
                if (!isFinite(horas) || horas < 0) return '—';
                if (horas < 1) return `${Math.max(1, Math.round(horas * 60))} min`;
                if (horas < 24) return `${Math.round(horas)} h`;
                const d = Math.floor(horas / 24), h = Math.round(horas - d * 24);
                return h ? `${d} d ${h} h` : `${d} d`;
            },

            // Promedio de horas por etapa a partir del historial (solo etapas ya concluidas)
            duracionesPorEtapa(historial) {
                const porOrden = {};
                (historial || []).forEach(h => {
                    const k = String(h.orden_id);
                    (porOrden[k] = porOrden[k] || []).push(h);
                });
                const acum = {};
                Object.values(porOrden).forEach(lista => {
                    lista.sort((a, b) => new Date(a.fecha) - new Date(b.fecha));
                    for (let i = 0; i < lista.length - 1; i++) {
                        const etapa = lista[i].estado_nuevo;
                        const hrs = this.horasEntre(lista[i].fecha, lista[i + 1].fecha);
                        if (!acum[etapa]) acum[etapa] = { total: 0, n: 0 };
                        acum[etapa].total += hrs;
                        acum[etapa].n += 1;
                    }
                });
                const out = {};
                Object.keys(acum).forEach(k => {
                    out[k] = { promedioH: Math.round((acum[k].total / acum[k].n) * 10) / 10, n: acum[k].n };
                });
                return out;
            },

            // Lunes 00:00 de la semana de la fecha dada
            inicioSemana(fecha = new Date()) {
                const d = new Date(fecha);
                d.setHours(0, 0, 0, 0);
                const dia = d.getDay();                 // 0 = domingo
                d.setDate(d.getDate() - (dia === 0 ? 6 : dia - 1));
                return d;
            },

            ordenarCola(a, b) {
                const pa = this.PRIORIDAD_ORDEN[a.prioridad || 'Normal'] ?? 2;
                const pb = this.PRIORIDAD_ORDEN[b.prioridad || 'Normal'] ?? 2;
                if (pa !== pb) return pa - pb;
                const fa = a.fecha_promesa ? new Date(a.fecha_promesa).getTime() : Infinity;
                const fb = b.fecha_promesa ? new Date(b.fecha_promesa).getTime() : Infinity;
                if (fa !== fb) return fa - fb;
                return Number(a.id) - Number(b.id);
            },

            // ------------------------------------------------------------------
            // Datos
            // ------------------------------------------------------------------
            async load() {
                if (this._cargando) return;
                this._cargando = true;
                try {
                    if (!this.miUserId && supabaseClient) {
                        try {
                            const { data } = await supabaseClient.auth.getUser();
                            this.miUserId = data && data.user ? data.user.id : null;
                        } catch (_) { /* sin sesión */ }
                    }
                    await Promise.all([API_Service.fetchOrders(true), API_Service.fetchPersonal()]);
                    await this.fetchExtras();
                    if (!this.esMecanico()) await this.fetchHistorial();
                    this.populateFiltros();
                    this.render();
                } finally {
                    this._cargando = false;
                }
                this.iniciarAutoRefresco();
            },

            async fetchExtras() {
                if (!supabaseClient) return;
                const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
                const { data, error } = await supabaseClient
                    .from('ordenes_trabajo')
                    .select('id, estacion, prioridad, fecha_promesa, apoyo_user_id, apoyo_nombre, estado_desde, falla_reportada, es_retrabajo, retrabajo_de')
                    .neq('estado', 'Cancelada')
                    .or(`estado.neq.Entregado,estado_desde.gte.${hoy.toISOString()}`);
                if (error) {
                    if (/estacion|prioridad|fecha_promesa|apoyo|estado_desde|retrabajo/i.test(error.message || '')) {
                        this.instalado = false;
                        this.extras = {};
                    } else {
                        showToast('No se pudieron cargar los datos del tablero: ' + error.message, true);
                    }
                } else {
                    this.instalado = true;
                    this.extras = {};
                    (data || []).forEach(r => { this.extras[String(r.id)] = r; });
                }
                const aviso = document.getElementById('tablero-aviso-sql');
                if (aviso) aviso.classList.toggle('hidden', this.instalado);
            },

            async fetchHistorial() {
                if (!supabaseClient || !this.instalado) { this.historial = []; return; }
                const desde = new Date(Date.now() - 60 * 24 * 3600000).toISOString();
                const { data, error } = await supabaseClient
                    .from('orden_estados_historial')
                    .select('orden_id, estado_anterior, estado_nuevo, fecha')
                    .gte('fecha', desde)
                    .order('fecha', { ascending: true })
                    .limit(5000);
                this.historial = error ? [] : (data || []);
            },

            iniciarAutoRefresco() {
                if (this._timer) return;
                // Cada 60 s, solo mientras la pestaña del tablero está visible (útil en la pantalla del taller)
                this._timer = setInterval(async () => {
                    const tab = document.getElementById('tab-tablero');
                    if (!tab || tab.classList.contains('hidden') || document.hidden) return;
                    if (!document.getElementById('modal-tablero-edit')?.classList.contains('hidden')) return;
                    await API_Service.fetchOrders(true);
                    await this.fetchExtras();
                    if (!this.esMecanico()) await this.fetchHistorial();
                    this.render();
                }, 60000);
            },

            // Órdenes visibles en el tablero (activas + entregadas hoy), con sus datos extra
            ordenesTablero() {
                const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
                const limiteAntiguas = new Date(Date.now() - this.DIAS_SIN_MOVIMIENTO * 24 * 3600000);
                let ocultas = 0;
                const lista = (State.orders || [])
                    .filter(o => o.estado !== 'Cancelada')
                    .map(o => {
                        const x = this.extras[String(o.id)] || {};
                        return {
                            ...o,
                            estacion: x.estacion ?? null,
                            prioridad: x.prioridad || 'Normal',
                            fecha_promesa: x.fecha_promesa || null,
                            apoyo_user_id: x.apoyo_user_id || null,
                            apoyo_nombre: x.apoyo_nombre || null,
                            estado_desde: x.estado_desde || o.fecha_ingreso,
                            falla_reportada: x.falla_reportada || '',
                            es_retrabajo: !!x.es_retrabajo,
                            retrabajo_de: x.retrabajo_de || null
                        };
                    })
                    .filter(o => {
                        if (o.estado !== 'Entregado') return true;
                        const ref = new Date(o.estado_desde || o.fecha_egreso || 0);
                        // Sin sql/011 no hay estado_desde confiable: se usa fecha_egreso
                        return ref >= hoy || (o.fecha_egreso && new Date(o.fecha_egreso) >= hoy);
                    })
                    .filter(o => {
                        // Órdenes viejas que nadie cerró (p. ej. quedaron en "Terminado" sin pasar a "Entregado")
                        if (o.estado === 'Entregado' || this.mostrarAntiguas) return true;
                        const ref = new Date(o.estado_desde || o.fecha_ingreso || Date.now());
                        if (ref < limiteAntiguas) { ocultas++; return false; }
                        return true;
                    });
                this.ocultasAntiguas = ocultas;
                return lista;
            },

            toggleAntiguas() {
                this.mostrarAntiguas = !this.mostrarAntiguas;
                this.render();
            },

            mecanicosActivos() {
                return (State.personal || []).filter(p => p.rol && p.rol.includes('Mecánico') && !p.fecha_egreso);
            },

            esMia(o) {
                const miNombre = (document.getElementById('user-display-name')?.innerText || '').trim().toLowerCase();
                return (this.miUserId && (o.tecnico_user_id === this.miUserId || o.apoyo_user_id === this.miUserId))
                    || (miNombre && ((o.tecnico_asignado || '').toLowerCase() === miNombre || (o.apoyo_nombre || '').toLowerCase() === miNombre));
            },

            // ------------------------------------------------------------------
            // Render
            // ------------------------------------------------------------------
            populateFiltros() {
                const sel = document.getElementById('tablero-filtro-mecanico');
                if (!sel) return;
                const prev = sel.value;
                const esc = Utils.escapeHtml;
                sel.innerHTML = (this.esMecanico() ? '<option value="MIOS">🙋 Mis carros</option>' : '')
                    + '<option value="ALL">👥 Todos los mecánicos</option>'
                    + '<option value="NONE">⚠️ Sin asignar</option>'
                    + this.mecanicosActivos().map(m => `<option value="${esc(m.nombre)}">🔧 ${esc(m.nombre)}</option>`).join('');
                if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev;
            },

            filtradas() {
                const filtro = document.getElementById('tablero-filtro-mecanico')?.value || 'ALL';
                const q = (document.getElementById('tablero-buscar')?.value || '').trim().toLowerCase();
                return this.ordenesTablero().filter(o => {
                    if (filtro === 'MIOS' && !this.esMia(o)) return false;
                    if (filtro === 'NONE' && o.tecnico_asignado && o.tecnico_asignado !== 'Sin Asignar') return false;
                    if (!['ALL', 'MIOS', 'NONE'].includes(filtro)
                        && (o.tecnico_asignado || '') !== filtro && (o.apoyo_nombre || '') !== filtro) return false;
                    if (q) {
                        const txt = [o.id, o.auto_placas, o.auto_marca, o.auto_modelo, o.cliente_nombre].join(' ').toLowerCase();
                        if (!txt.includes(q)) return false;
                    }
                    return true;
                });
            },

            render() {
                const board = document.getElementById('tablero-board');
                if (!board) return;
                const ahora = new Date();
                const todas = this.ordenesTablero();
                const visibles = this.filtradas();
                const estadosConocidos = this.ETAPAS.map(e => e.estado);

                this.renderKpis(todas, ahora);
                const avisoAnt = document.getElementById('tablero-aviso-antiguas');
                if (avisoAnt) {
                    avisoAnt.classList.toggle('hidden', !this.ocultasAntiguas && !this.mostrarAntiguas);
                    avisoAnt.innerHTML = this.mostrarAntiguas
                        ? `Mostrando también órdenes sin movimiento en más de ${this.DIAS_SIN_MOVIMIENTO} días. <button onclick="Taller_Engine.toggleAntiguas()" class="underline font-bold">Ocultarlas</button>`
                        : `${this.ocultasAntiguas} orden(es) abiertas sin movimiento en más de ${this.DIAS_SIN_MOVIMIENTO} días no se muestran (probablemente ya se entregaron y no se cerraron). <button onclick="Taller_Engine.toggleAntiguas()" class="underline font-bold">Mostrarlas para cerrarlas</button>`;
                }
                this.renderEstaciones(todas);

                board.innerHTML = this.ETAPAS.map((etapa, idx) => {
                    const items = visibles
                        .filter(o => o.estado === etapa.estado || (idx === 0 && !estadosConocidos.includes(o.estado)))
                        .sort((a, b) => this.ordenarCola(a, b));
                    return `
                        <div class="flex-shrink-0 w-72 flex flex-col bg-slate-50/70 border border-slate-200 rounded-2xl"
                             ondragover="event.preventDefault(); this.classList.add('ring-2','ring-blue-300')"
                             ondragleave="this.classList.remove('ring-2','ring-blue-300')"
                             ondrop="this.classList.remove('ring-2','ring-blue-300'); Taller_Engine.onDrop(event, '${etapa.estado}')">
                            <div class="px-3 py-2 rounded-t-2xl border-b ${etapa.head} flex items-center justify-between">
                                <span class="text-xs font-black uppercase tracking-wide">${etapa.titulo}</span>
                                <span class="text-xs font-black bg-white/70 rounded-full px-2">${items.length}</span>
                            </div>
                            <div class="p-2 flex flex-col gap-2 min-h-[120px] max-h-[70vh] overflow-y-auto">
                                ${items.map(o => this.cardHtml(o, idx, ahora)).join('') || '<p class="text-[11px] text-slate-300 text-center py-6">Arrastra aquí</p>'}
                            </div>
                        </div>`;
                }).join('');

                this.renderColas(todas);
                if (!this.esMecanico()) this.renderMetricas(ahora);
            },

            cardHtml(o, idx, ahora) {
                const esc = Utils.escapeHtml;
                const etapa = this.ETAPAS[idx];
                const horas = this.horasEntre(o.estado_desde, ahora);
                const atorado = etapa.alertaH !== null && horas > etapa.alertaH;
                const promesa = o.fecha_promesa ? new Date(o.fecha_promesa) : null;
                const atrasado = promesa && promesa < ahora && !['Terminado', 'Entregado'].includes(o.estado);
                const sinMec = !o.tecnico_asignado || o.tecnico_asignado === 'Sin Asignar';
                const prev = idx > 0 ? this.ETAPAS[idx - 1] : null;
                const next = idx < this.ETAPAS.length - 1 ? this.ETAPAS[idx + 1] : null;
                const puedeMoverA = e => !(this.esMecanico() && e.estado === 'Entregado');
                const fmtPromesa = promesa ? promesa.toLocaleString('es-MX', { weekday: 'short', day: '2-digit', hour: 'numeric', minute: '2-digit' }) : '';

                return `
                    <div draggable="true" ondragstart="event.dataTransfer.setData('text/plain','${Number(o.id)}')"
                         class="bg-white border ${atorado || atrasado ? 'border-rose-300 ring-1 ring-rose-200' : 'border-slate-200'} rounded-xl p-3 shadow-sm cursor-grab active:cursor-grabbing text-xs flex flex-col gap-1.5">
                        <div class="flex items-start justify-between gap-2">
                            <div>
                                <span class="font-black text-slate-900">#${Number(o.id)}</span>
                                <span class="font-bold text-slate-700 ml-1">${esc(o.auto_placas || 'S/P')}</span>
                            </div>
                            <div class="flex gap-1 items-center">
                                ${o.estacion ? `<span class="px-1.5 py-0.5 rounded-md bg-slate-800 text-white text-[10px] font-bold">E${Number(o.estacion)}</span>` : ''}
                                ${o.prioridad !== 'Normal' ? `<span class="px-1.5 py-0.5 rounded-md border text-[10px] font-bold ${this.PRIORIDAD_CLS[o.prioridad] || ''}">${esc(o.prioridad)}</span>` : ''}
                                ${o.es_retrabajo ? `<span class="px-1.5 py-0.5 rounded-md border border-rose-300 bg-rose-50 text-rose-700 text-[10px] font-bold" title="Retrabajo / garantía${o.retrabajo_de ? ' de la orden #' + Number(o.retrabajo_de) : ''}">Garantía</span>` : ''}
                            </div>
                        </div>
                        <div class="text-slate-700 font-semibold">${esc(o.auto_marca || '')} ${esc(o.auto_modelo || '')}</div>
                        <div class="text-[11px] text-slate-400 truncate">${esc(o.cliente_nombre || '')}${o.falla_reportada ? ' · ' + esc(o.falla_reportada) : ''}</div>
                        <div class="text-[11px] ${sinMec ? 'text-rose-600 font-bold' : 'text-slate-600'}">
                            🔧 ${sinMec ? 'Sin asignar' : esc(o.tecnico_asignado)}${o.apoyo_nombre ? ` <span class="text-slate-400">+ ${esc(o.apoyo_nombre)}</span>` : ''}
                        </div>
                        ${!estadoConocido(o.estado, this.ETAPAS) ? `<div class="text-[10px] text-amber-600">Estado: ${esc(o.estado)}</div>` : ''}
                        <div class="flex items-center justify-between text-[11px]">
                            ${etapa.alertaH !== null
                                ? `<span class="${atorado ? 'text-rose-600 font-bold' : 'text-slate-400'}">⏱ ${this.formatoDuracion(horas)} aquí</span>`
                                : `<span class="text-slate-400">✅ ${o.fecha_egreso ? new Date(o.fecha_egreso).toLocaleTimeString('es-MX', { hour: 'numeric', minute: '2-digit' }) : 'hoy'}</span>`}
                            ${promesa ? `<span class="${atrasado ? 'text-rose-600 font-bold' : 'text-slate-500'}">📅 ${esc(fmtPromesa)}</span>` : ''}
                        </div>
                        <div class="flex items-center gap-1 pt-1 border-t border-slate-100">
                            ${prev && puedeMoverA(prev) && o.estado !== 'Entregado' ? `<button onclick="Taller_Engine.moverA(${Number(o.id)}, '${prev.estado}')" title="Regresar a ${prev.titulo}" class="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold">◀</button>` : ''}
                            ${next && puedeMoverA(next) ? `<button onclick="Taller_Engine.moverA(${Number(o.id)}, '${next.estado}')" class="flex-1 px-2 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold truncate">${next.estado === 'Entregado' ? 'Entregar' : next.titulo} ▶</button>` : '<span class="flex-1"></span>'}
                            <button onclick="Taller_Engine.openEdit(${Number(o.id)})" title="Editar" class="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600"><span class="material-icons text-sm leading-none align-middle">edit</span></button>
                        </div>
                    </div>`;

                function estadoConocido(est, etapas) { return etapas.some(e => e.estado === est); }
            },

            renderKpis(todas, ahora) {
                const activas = todas.filter(o => o.estado !== 'Entregado');
                const esperandoRef = activas.filter(o => o.estado === 'Esperando Refacciones');
                const maxEspera = esperandoRef.reduce((m, o) => Math.max(m, this.horasEntre(o.estado_desde, ahora)), 0);
                const atrasados = activas.filter(o => o.fecha_promesa && new Date(o.fecha_promesa) < ahora && o.estado !== 'Terminado').length;
                const listos = activas.filter(o => o.estado === 'Terminado').length;
                const sinAsignar = activas.filter(o => !o.tecnico_asignado || o.tecnico_asignado === 'Sin Asignar').length;
                const set = (id, v) => { const el = document.getElementById(id); if (el) el.innerHTML = v; };
                set('tablero-kpi-activos', activas.length);
                set('tablero-kpi-refacciones', esperandoRef.length
                    + (esperandoRef.length ? `<span class="text-xs font-bold text-amber-600 block">la más larga: ${this.formatoDuracion(maxEspera)}</span>` : ''));
                set('tablero-kpi-atrasados', atrasados);
                set('tablero-kpi-listos', listos);
                set('tablero-kpi-sinasignar', sinAsignar);
            },

            renderEstaciones(todas) {
                const cont = document.getElementById('tablero-estaciones');
                if (!cont) return;
                if (!this.instalado) { cont.innerHTML = ''; return; }
                const esc = Utils.escapeHtml;
                const activas = todas.filter(o => o.estado !== 'Entregado' && o.estacion);
                let ocupadas = 0;
                const html = [];
                for (let n = 1; n <= this.NUM_ESTACIONES; n++) {
                    const enEst = activas.filter(o => Number(o.estacion) === n);
                    if (enEst.length) ocupadas++;
                    const etapaDe = o => (this.ETAPAS.find(e => e.estado === o.estado) || this.ETAPAS[0]);
                    html.push(`
                        <div class="border rounded-xl p-2 text-[11px] ${enEst.length ? 'bg-white border-slate-300' : 'bg-slate-50 border-dashed border-slate-200'} ${enEst.length > 1 ? 'ring-2 ring-rose-300' : ''}">
                            <div class="font-black text-slate-500 uppercase text-[10px] mb-1">Estación ${n}</div>
                            ${enEst.length ? enEst.map(o => `
                                <button onclick="Taller_Engine.openEdit(${Number(o.id)})" class="block text-left w-full hover:bg-slate-50 rounded">
                                    <span class="font-bold text-slate-800">#${Number(o.id)} ${esc(o.auto_placas || '')}</span>
                                    <span class="block text-slate-500 truncate">${esc(o.tecnico_asignado || 'Sin asignar')}</span>
                                    <span class="inline-block mt-0.5 px-1.5 rounded border ${etapaDe(o).chip}">${etapaDe(o).titulo}</span>
                                </button>`).join('') : '<span class="text-slate-300 font-bold">Libre</span>'}
                        </div>`);
                }
                cont.innerHTML = html.join('');
                const k = document.getElementById('tablero-kpi-estaciones');
                if (k) k.innerText = `${ocupadas} / ${this.NUM_ESTACIONES}`;
            },

            renderColas(todas) {
                const cont = document.getElementById('tablero-colas');
                if (!cont) return;
                const esc = Utils.escapeHtml;
                const activas = todas.filter(o => o.estado !== 'Entregado' && o.estado !== 'Terminado');
                const grupos = this.mecanicosActivos().map(m => ({
                    nombre: m.nombre,
                    items: activas.filter(o => (o.tecnico_user_id && o.tecnico_user_id === m.user_id) || (o.tecnico_asignado || '').toLowerCase() === (m.nombre || '').toLowerCase())
                }));
                const sinAsignar = activas.filter(o => !o.tecnico_asignado || o.tecnico_asignado === 'Sin Asignar');
                if (sinAsignar.length) grupos.unshift({ nombre: 'Sin asignar', items: sinAsignar, alerta: true });

                const filtro = document.getElementById('tablero-filtro-mecanico')?.value;
                const mostrar = filtro === 'MIOS'
                    ? grupos.filter(g => g.items.some(o => this.esMia(o)))
                    : grupos;

                cont.innerHTML = mostrar.map(g => `
                    <div class="bg-white border ${g.alerta ? 'border-rose-200' : 'border-slate-200'} rounded-2xl p-4 shadow-sm">
                        <div class="flex items-center justify-between mb-2">
                            <span class="font-bold text-sm ${g.alerta ? 'text-rose-600' : 'text-slate-800'}">${g.alerta ? '⚠️' : '🔧'} ${esc(g.nombre)}</span>
                            <span class="text-xs font-bold text-slate-400">${g.items.length} pendiente(s)</span>
                        </div>
                        ${g.items.length ? `<ol class="flex flex-col gap-1">${g.items.sort((a, b) => this.ordenarCola(a, b)).map((o, i) => {
                            const e = this.ETAPAS.find(x => x.estado === o.estado) || this.ETAPAS[0];
                            return `<li class="flex items-center justify-between gap-2 text-xs">
                                <button onclick="Taller_Engine.openEdit(${Number(o.id)})" class="text-left hover:underline truncate">
                                    <span class="text-slate-400 font-bold">${i + 1}.</span> #${Number(o.id)} ${esc(o.auto_placas || '')} <span class="text-slate-400">${esc(o.auto_marca || '')}</span>
                                    ${o.prioridad !== 'Normal' ? `<span class="ml-1 px-1 rounded border text-[10px] font-bold ${this.PRIORIDAD_CLS[o.prioridad] || ''}">${esc(o.prioridad)}</span>` : ''}
                                </button>
                                <span class="flex-shrink-0 px-1.5 rounded border text-[10px] ${e.chip}">${e.titulo}</span>
                            </li>`;
                        }).join('')}</ol>` : '<p class="text-xs text-slate-300">Sin trabajo asignado — puede tomar uno de "Sin asignar".</p>'}
                    </div>`).join('') || '<p class="text-xs text-slate-400">No hay mecánicos activos registrados.</p>';
            },

            renderMetricas(ahora) {
                const cont = document.getElementById('tablero-metricas');
                if (!cont) return;
                if (!this.instalado) {
                    cont.innerHTML = '<p class="text-xs text-slate-400">Las métricas se activan al correr sql/011_tablero_taller.sql.</p>';
                    return;
                }
                const esc = Utils.escapeHtml;
                const hace30 = new Date(ahora.getTime() - 30 * 24 * 3600000);
                const hist30 = this.historial.filter(h => new Date(h.fecha) >= hace30);
                const dur = this.duracionesPorEtapa(hist30);
                const etapasMedidas = this.ETAPAS.filter(e => e.estado !== 'Entregado' && dur[e.estado]);
                const maxH = Math.max(1, ...etapasMedidas.map(e => dur[e.estado].promedioH));

                // Días promedio de ingreso a entrega (entregadas en los últimos 30 días según historial)
                const entregas = {};
                hist30.filter(h => h.estado_nuevo === 'Entregado').forEach(h => { entregas[String(h.orden_id)] = h.fecha; });
                const estancias = Object.keys(entregas).map(id => {
                    const o = (State.orders || []).find(x => String(x.id) === id);
                    return o && o.fecha_ingreso ? this.horasEntre(o.fecha_ingreso, entregas[id]) / 24 : null;
                }).filter(v => v !== null);
                const promDias = estancias.length ? (estancias.reduce((a, b) => a + b, 0) / estancias.length) : null;

                cont.innerHTML = `
                    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
                        <div>
                            <h4 class="text-xs font-black text-slate-500 uppercase mb-3">Tiempo promedio por etapa · últimos 30 días</h4>
                            ${etapasMedidas.length ? etapasMedidas.map(e => `
                                <div class="mb-2">
                                    <div class="flex justify-between text-xs mb-0.5">
                                        <span class="font-semibold text-slate-700">${e.titulo}</span>
                                        <span class="font-bold ${dur[e.estado].promedioH > e.alertaH ? 'text-rose-600' : 'text-slate-600'}">${this.formatoDuracion(dur[e.estado].promedioH)} <span class="text-slate-300 font-normal">(${dur[e.estado].n})</span></span>
                                    </div>
                                    <div class="h-2 bg-slate-100 rounded-full overflow-hidden"><div class="h-full rounded-full ${e.estado === 'Esperando Refacciones' ? 'bg-amber-400' : 'bg-blue-400'}" style="width:${Math.round(dur[e.estado].promedioH / maxH * 100)}%"></div></div>
                                </div>`).join('')
                            : '<p class="text-xs text-slate-400">Aún no hay suficientes movimientos registrados. Las métricas se llenan solas conforme muevan los carros en el tablero.</p>'}
                            <div class="mt-4 p-3 bg-slate-50 rounded-xl text-xs flex justify-between">
                                <span class="text-slate-500 font-semibold">Días promedio de ingreso a entrega</span>
                                <span class="font-black text-slate-800">${promDias !== null ? promDias.toFixed(1) + ' días' : '—'} <span class="text-slate-300 font-normal">${estancias.length ? `(${estancias.length} entregas)` : ''}</span></span>
                            </div>
                        </div>
                        <div>
                            <h4 class="text-xs font-black text-slate-500 uppercase mb-3">Productividad y bono</h4>
                            <p class="text-xs text-slate-500 mb-3">Las horas facturadas por mecánico, su eficiencia y el bono semanal están en <b>Prod. Mecánicos</b>, para tener un solo número oficial.</p>
                            <button onclick="UI_Controller.switchTab('rendimiento-mecanicos')" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3 py-2 rounded-xl text-xs">Ver horas y bono de la semana</button>
                        </div>
                    </div>`;
            },

            // ------------------------------------------------------------------
            // Acciones
            // ------------------------------------------------------------------
            onDrop(ev, estado) {
                ev.preventDefault();
                const id = Number(ev.dataTransfer.getData('text/plain'));
                if (id) this.moverA(id, estado);
            },

            moverA(id, nuevoEstado) {
                const o = this.ordenesTablero().find(x => Number(x.id) === Number(id))
                    || (State.orders || []).find(x => Number(x.id) === Number(id));
                if (!o || o.estado === nuevoEstado) return;
                if (this.esMecanico() && (nuevoEstado === 'Entregado' || o.estado === 'Entregado')) {
                    showToast('La entrega del vehículo la registra recepción/administración.', true);
                    return;
                }
                if (nuevoEstado === 'Entregado') {
                    const pago = o.estado_pago && o.estado_pago !== 'Pagado' ? ` Ojo: el pago está como "${o.estado_pago}".` : '';
                    customConfirm('¿Entregar vehículo?', `Orden #${o.id} · ${o.auto_placas || ''}. Se registra la fecha de salida y se libera la estación.${pago}`,
                        () => this.aplicarCambios(o, { estado: 'Entregado' }));
                    return;
                }
                this.aplicarCambios(o, { estado: nuevoEstado });
            },

            async aplicarCambios(orden, fields) {
                const cambios = { ...fields };
                if (cambios.estado === 'Entregado') {
                    if (!orden.fecha_egreso) cambios.fecha_egreso = new Date().toISOString();
                    if (this.instalado) cambios.estacion = null;
                }
                if (!this.instalado) {
                    ['estacion', 'prioridad', 'fecha_promesa', 'apoyo_user_id', 'apoyo_nombre', 'es_retrabajo', 'retrabajo_de'].forEach(k => delete cambios[k]);
                }
                const { error } = await supabaseClient.from('ordenes_trabajo').update(cambios).eq('id', orden.id);
                if (error) { showToast('No se pudo guardar: ' + error.message, true); return false; }

                const ESTADOS_CERRADOS = ['Terminado', 'Entregado'];
                const seCerro = cambios.estado && ESTADOS_CERRADOS.includes(cambios.estado) && !ESTADOS_CERRADOS.includes(orden.estado);

                // Actualización inmediata en pantalla, luego se sincroniza con la base de datos
                const enState = (State.orders || []).find(x => Number(x.id) === Number(orden.id));
                if (enState) Object.assign(enState, cambios);
                const x = this.extras[String(orden.id)] || (this.extras[String(orden.id)] = {});
                Object.assign(x, cambios);
                if (cambios.estado) x.estado_desde = new Date().toISOString();
                this.render();
                showToast(cambios.estado && cambios.estado !== orden.estado
                    ? `#${orden.id} → ${(this.ETAPAS.find(e => e.estado === cambios.estado) || {}).titulo || cambios.estado}`
                    : 'Cambios guardados.');

                await API_Service.fetchOrders(true);
                await this.fetchExtras();
                if (!this.esMecanico()) await this.fetchHistorial();
                this.render();

                if (seCerro && typeof Maintenance_Engine !== 'undefined') {
                    Maintenance_Engine.onOrderClosed({ ...orden, ...cambios, conceptos: (enState || orden).conceptos });
                }
                return true;
            },

            openEdit(id) {
                const o = this.ordenesTablero().find(x => Number(x.id) === Number(id));
                if (!o) return;
                this.editandoId = Number(id);
                const esc = Utils.escapeHtml;
                const mec = this.esMecanico();
                document.getElementById('tablero-edit-titulo').innerText = `Orden #${o.id} · ${o.auto_placas || ''}`;
                document.getElementById('tablero-edit-sub').innerText = `${o.auto_marca || ''} ${o.auto_modelo || ''} · ${o.cliente_nombre || ''}`;

                const selEstado = document.getElementById('tablero-edit-estado');
                selEstado.innerHTML = this.ETAPAS
                    .filter(e => !(mec && e.estado === 'Entregado') || o.estado === 'Entregado')
                    .map(e => `<option value="${esc(e.estado)}">${esc(e.titulo)}</option>`).join('');
                selEstado.value = o.estado;
                selEstado.disabled = mec && o.estado === 'Entregado';

                const mecs = this.mecanicosActivos();
                const valMec = m => m.user_id || m.id;
                const selMec = document.getElementById('tablero-edit-mecanico');
                selMec.innerHTML = '<option value="">👤 Sin asignar</option>'
                    + mecs.map(m => `<option value="${esc(valMec(m))}">🔧 ${esc(m.nombre)}</option>`).join('');
                const mecActual = mecs.find(m => (o.tecnico_user_id && m.user_id === o.tecnico_user_id) || (m.nombre || '').toLowerCase() === (o.tecnico_asignado || '').toLowerCase());
                if (!mecActual && o.tecnico_asignado && o.tecnico_asignado !== 'Sin Asignar') {
                    // Mecánico dado de baja u otro rol: se conserva la asignación existente
                    selMec.insertAdjacentHTML('beforeend', `<option value="__actual__">${esc(o.tecnico_asignado)} (actual)</option>`);
                    selMec.value = '__actual__';
                } else {
                    selMec.value = mecActual ? valMec(mecActual) : '';
                }

                const activos = (State.personal || []).filter(p => !p.fecha_egreso);
                const selApoyo = document.getElementById('tablero-edit-apoyo');
                selApoyo.innerHTML = '<option value="">— Nadie —</option>'
                    + activos.map(p => `<option value="${esc(valMec(p))}">${esc(p.nombre)}${p.rol ? ' · ' + esc(p.rol) : ''}</option>`).join('');
                const apoyoActual = activos.find(p => (o.apoyo_user_id && String(valMec(p)) === String(o.apoyo_user_id)) || (o.apoyo_nombre && p.nombre === o.apoyo_nombre));
                selApoyo.value = apoyoActual ? valMec(apoyoActual) : '';

                const selEst = document.getElementById('tablero-edit-estacion');
                selEst.innerHTML = '<option value="">Sin estación</option>'
                    + Array.from({ length: this.NUM_ESTACIONES }, (_, i) => `<option value="${i + 1}">Estación ${i + 1}</option>`).join('');
                selEst.value = o.estacion ? String(o.estacion) : '';

                document.getElementById('tablero-edit-prioridad').value = o.prioridad || 'Normal';
                const prom = document.getElementById('tablero-edit-promesa');
                if (o.fecha_promesa) {
                    const d = new Date(o.fecha_promesa);
                    const pad = n => String(n).padStart(2, '0');
                    prom.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
                } else {
                    prom.value = '';
                }

                document.getElementById('tablero-edit-retrabajo').checked = !!o.es_retrabajo;
                document.getElementById('tablero-edit-retrabajo-de').value = o.retrabajo_de || '';

                // Mecánico: solo cambia el estado. Sin sql/011: solo estado y mecánico.
                document.querySelectorAll('.tablero-edit-gestion').forEach(el => el.classList.toggle('hidden', mec));
                document.querySelectorAll('.tablero-edit-extra').forEach(el => el.classList.toggle('hidden', mec || !this.instalado));

                document.getElementById('modal-tablero-edit').classList.remove('hidden');
            },

            closeEdit() {
                document.getElementById('modal-tablero-edit').classList.add('hidden');
                this.editandoId = null;
            },

            abrirOrdenCompleta() {
                const id = this.editandoId;
                this.closeEdit();
                if (id) UI_Controller.openEditModal(id);
            },

            async saveEdit() {
                const o = this.ordenesTablero().find(x => Number(x.id) === Number(this.editandoId));
                if (!o) return;
                const fields = { estado: document.getElementById('tablero-edit-estado').value };

                if (!this.esMecanico()) {
                    const valMec = document.getElementById('tablero-edit-mecanico').value;
                    if (valMec !== '__actual__') {
                        const m = (State.personal || []).find(p => (p.user_id && p.user_id === valMec) || String(p.id) === valMec);
                        fields.tecnico_user_id = m ? (m.user_id || null) : null;
                        fields.tecnico_asignado = m ? m.nombre : 'Sin Asignar';
                    }
                    const valApoyo = document.getElementById('tablero-edit-apoyo').value;
                    const a = valApoyo ? (State.personal || []).find(p => (p.user_id && p.user_id === valApoyo) || String(p.id) === valApoyo) : null;
                    if (a && fields.tecnico_asignado && a.nombre === fields.tecnico_asignado) {
                        showToast('El apoyo no puede ser el mismo mecánico asignado.', true);
                        return;
                    }
                    fields.apoyo_user_id = a ? String(a.user_id || a.id) : null;
                    fields.apoyo_nombre = a ? a.nombre : null;
                    const est = document.getElementById('tablero-edit-estacion').value;
                    fields.estacion = est ? Number(est) : null;
                    fields.prioridad = document.getElementById('tablero-edit-prioridad').value || 'Normal';
                    const prom = document.getElementById('tablero-edit-promesa').value;
                    fields.fecha_promesa = prom ? new Date(prom).toISOString() : null;
                    fields.es_retrabajo = document.getElementById('tablero-edit-retrabajo').checked;
                    const orig = parseInt(document.getElementById('tablero-edit-retrabajo-de').value, 10);
                    if (fields.es_retrabajo && orig && orig === Number(o.id)) {
                        showToast('La orden original no puede ser la misma orden.', true);
                        return;
                    }
                    fields.retrabajo_de = fields.es_retrabajo && orig ? orig : null;
                }

                const guardar = async () => {
                    const ok = await this.aplicarCambios(o, fields);
                    if (ok) this.closeEdit();
                };

                // Estación ocupada por otro vehículo activo
                if (this.instalado && fields.estacion && fields.estado !== 'Entregado') {
                    const otro = this.ordenesTablero().find(x => Number(x.id) !== Number(o.id) && x.estado !== 'Entregado' && Number(x.estacion) === fields.estacion);
                    if (otro) {
                        customConfirm('Estación ocupada', `La estación ${fields.estacion} la tiene la orden #${otro.id} (${otro.auto_placas || ''}). ¿Asignarla de todos modos?`, guardar);
                        return;
                    }
                }
                await guardar();
            },

            // ------------------------------------------------------------------
            // Auto-diagnóstico
            // ------------------------------------------------------------------
            runSelfTest() {
                const results = [];
                const check = (label, actual, expected) => results.push({ label, actual, expected, ok: actual === expected, raw: true });

                check('Tablero: 90 minutos se muestran como "2 h"', this.formatoDuracion(1.5), '2 h');
                check('Tablero: 30 horas se muestran como "1 d 6 h"', this.formatoDuracion(30), '1 d 6 h');
                check('Tablero: 20 minutos se muestran como "20 min"', this.formatoDuracion(1 / 3), '20 min');

                const hist = [
                    { orden_id: 1, estado_nuevo: 'Recepcionado',          fecha: '2026-12-14T09:00:00Z' },
                    { orden_id: 1, estado_nuevo: 'En Diagnóstico',        fecha: '2026-12-14T10:00:00Z' },
                    { orden_id: 1, estado_nuevo: 'Esperando Refacciones', fecha: '2026-12-14T12:00:00Z' },
                    { orden_id: 1, estado_nuevo: 'En reparación',         fecha: '2026-12-15T12:00:00Z' },
                    { orden_id: 1, estado_nuevo: 'Terminado',             fecha: '2026-12-15T16:00:00Z' },
                    { orden_id: 2, estado_nuevo: 'Esperando Refacciones', fecha: '2026-12-15T09:00:00Z' },
                    { orden_id: 2, estado_nuevo: 'En reparación',         fecha: '2026-12-15T21:00:00Z' }
                ];
                const d = this.duracionesPorEtapa(hist);
                check('Tablero: promedio esperando refacciones (24 h y 12 h) = 18 h', d['Esperando Refacciones'] ? d['Esperando Refacciones'].promedioH : null, 18);
                check('Tablero: la etapa abierta (sin siguiente movimiento) no se cuenta', d['Terminado'] === undefined, true);

                const lun = this.inicioSemana(new Date(2026, 11, 17, 10));
                check('Tablero: el inicio de semana del jueves 17-dic es el lunes 14-dic',
                    `${lun.getFullYear()}-${lun.getMonth() + 1}-${lun.getDate()} ${lun.getHours()}:00`, '2026-12-14 0:00');
                check('Tablero: el inicio de semana de un domingo es el lunes anterior',
                    this.inicioSemana(new Date(2026, 11, 20, 10)).getDate(), 14);

                const cola = [
                    { id: 9, prioridad: 'Normal', fecha_promesa: null },
                    { id: 8, prioridad: 'Normal', fecha_promesa: '2026-12-18T17:00:00Z' },
                    { id: 7, prioridad: 'Urgente', fecha_promesa: null }
                ].sort((a, b) => this.ordenarCola(a, b)).map(o => o.id).join(',');
                check('Tablero: la cola va por prioridad y luego por fecha prometida', cola, '7,8,9');
                return results;
            }
        };
