const express = require('express');
const session = require('express-session');
const bcrypt = require('bcrypt');
const db = require('./database');

const app = express();

app.set('view engine', 'ejs');
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(session({
    secret: 'segredo_ponto_paralelo',
    resave: false,
    saveUninitialized: false
}));

// Servir ficheiros estáticos (CSS, etc.)
app.use(express.static('public'));

// Redirecionar raiz para o login
app.get('/', (req, res) => res.redirect('/login'));

// Middleware de Autenticação Geral
function autenticar(req, res, next) {
    if (!req.session.user) return res.redirect('/login');
    if (req.session.user.primeiro_acesso === 1) return res.redirect('/alterar-pin');
    next();
}

// Middleware para restringir a importação estritamente à conta gestor_app
function apenasAdmin(req, res, next) {
    if (!req.session.user || req.session.user.username !== 'gestor_app') {
        return res.status(403).send("Acesso Negado. Apenas a conta gestor_app pode aceder a esta área.");
    }
    next();
}

// --- FUNÇÃO DE CÁLCULO DE TEMPO (Com suporte a fechos após meia-noite) ---
function calcularMinutosEntre(horaIni, horaFim, cruzaMeiaNoite = false) {
    const [h1, m1] = horaIni.split(':').map(Number);
    const [h2, m2] = horaFim.split(':').map(Number);
    let min1 = h1 * 60 + m1;
    let min2 = h2 * 60 + m2;
    if (cruzaMeiaNoite || min2 <= min1) {
        min2 += 24 * 60;
    }
    return min2 - min1;
}

// Helper para renderizar 'importar' com a lista de funcionários disponíveis e filtro ativo
function formatarHorasEsperadas(h) {
    if (!h.entrada_prevista || !h.saida_prevista) return 'N/A';

    const [hEntPrev, mEntPrev] = h.entrada_prevista.split(':').map(Number);
    const [hSaiPrev, mSaiPrev] = h.saida_prevista.split(':').map(Number);
    const turnoPassaMeiaNoite = (hSaiPrev * 60 + mSaiPrev) <= (hEntPrev * 60 + mEntPrev);

    // Desconta apenas 30m quando há refeição (evita somar pausa_minutos em duplicado)
    const descontoRefeicao = h.refeicao === 1 ? 30 : 0;
    const totalMin = Math.max(
        0,
        calcularMinutosEntre(h.entrada_prevista, h.saida_prevista, turnoPassaMeiaNoite) - descontoRefeicao
    );

    const horas = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return mins > 0 ? `${horas}h ${mins}m` : `${horas}h`;
}

function renderImportar(res, { mensagem = null, erro = null, filtroFunc = '' } = {}) {
    db.all(`
        SELECT DISTINCT f.username, f.nome_completo
        FROM horarios_previstos h
        JOIN funcionarios f ON h.funcionario_id = f.id
        ORDER BY f.username ASC
    `, [], (errFunc, funcionarios) => {
        if (errFunc) {
            console.error('Erro ao carregar funcionários para filtro:', errFunc);
        }

        let sql = `
            SELECT h.*, f.nome_completo, f.username 
            FROM horarios_previstos h 
            JOIN funcionarios f ON h.funcionario_id = f.id
        `;
        const params = [];

        if (filtroFunc) {
            sql += ` WHERE LOWER(TRIM(f.username)) = LOWER(TRIM(?))`;
            params.push(filtroFunc);
        }

        sql += ` ORDER BY h.data DESC, h.entrada_prevista DESC`;

        db.all(sql, params, (errHor, horarios) => {
            if (errHor) {
                console.error('Erro ao carregar horários ativos:', errHor);
            }

            const horariosComDuracao = (horarios || []).map(h => ({
                ...h,
                horas_esperadas: formatarHorasEsperadas(h)
            }));

            res.render('importar', {
                mensagem,
                erro,
                horarios: horariosComDuracao,
                funcionarios: funcionarios || [],
                filtroFunc
            });
        });
    });
}
// --- AUTENTICAÇÃO INTELIGENTE (Criação automática se PIN for 0000 com Hash) ---
app.get('/login', (req, res) => res.render('login', { erro: null }));

app.post('/login', (req, res) => {
    const { username, pin } = req.body;
    const cleanUsername = username.trim().toLowerCase();

    db.get('SELECT * FROM funcionarios WHERE username = ?', [cleanUsername], async (err, user) => {
        if (!user) {
            if (pin === '0000') {
                const partes = cleanUsername.split('.');
                const nomeFormatado = partes.length > 1 ? `${partes[0].toUpperCase()}. ${partes[1].charAt(0).toUpperCase() + partes[1].slice(1)}` : cleanUsername;

                try {
                    const hashedPin = await bcrypt.hash('0000', 10);
                    db.run('INSERT INTO funcionarios (username, nome_completo, pin, primeiro_acesso) VALUES (?, ?, ?, 1)', 
                        [cleanUsername, nomeFormatado, hashedPin], function(err) {
                            if (err) return res.render('login', { erro: 'Erro ao criar conta automática.' });
                            
                            db.get('SELECT * FROM funcionarios WHERE id = ?', [this.lastID], (err, novoUser) => {
                                req.session.user = novoUser;
                                return res.redirect('/alterar-pin');
                            });
                        });
                } catch (e) {
                    return res.render('login', { erro: 'Erro interno ao processar a segurança.' });
                }
            } else {
                return res.render('login', { erro: 'Utilizador não encontrado. Use o PIN 0000 no primeiro acesso.' });
            }
        } else {
            let senhaValida = false;

            // Se o pin na BD já estiver encriptado (começa por $2), comparamos com bcrypt
            if (user.pin && user.pin.startsWith('$2')) {
                senhaValida = await bcrypt.compare(pin, user.pin);
            } else {
                // Legado: se estiver em texto plano, validamos e encriptamos de imediato na BD
                if (user.pin === pin) {
                    senhaValida = true;
                    try {
                        const novoHash = await bcrypt.hash(pin, 10);
                        db.run('UPDATE funcionarios SET pin = ? WHERE id = ?', [novoHash, user.id]);
                    } catch (e) {
                        console.error('Erro ao atualizar hash legado:', e);
                    }
                }
            }

            if (!senhaValida) {
                return res.render('login', { erro: 'PIN incorreto.' });
            }

            req.session.user = user;
            if (user.primeiro_acesso === 1 || pin === '0000') {
                return res.redirect('/alterar-pin');
            }

            if (user.username === 'gestor_app') {
                return res.redirect('/admin/importar');
            }

            res.redirect('/portal');
        }
    });
});

app.get('/alterar-pin', (req, res) => {
    if (!req.session.user) return res.redirect('/login');
    res.render('alterar_pin', { erro: null });
});

app.post('/alterar-pin', async (req, res) => {
    if (!req.session.user) return res.redirect('/login');
    const { novo_pin } = req.body;
    if (!novo_pin || novo_pin.length < 4) {
        return res.render('alterar_pin', { erro: 'O PIN deve ter pelo menos 4 dígitos.' });
    }

    try {
        const hashedPin = await bcrypt.hash(novo_pin, 10);
        db.run('UPDATE funcionarios SET pin = ?, primeiro_acesso = 0 WHERE id = ?', [hashedPin, req.session.user.id], () => {
            req.session.user.primeiro_acesso = 0;
            req.session.user.pin = hashedPin;
            res.redirect('/portal');
        });
    } catch (e) {
        res.render('alterar_pin', { erro: 'Erro ao encriptar o novo PIN.' });
    }
});

// --- ALTERAR PASSWORD / PIN A PARTIR DO PORTAL ---
app.post('/portal/alterar-password', autenticar, async (req, res) => {
    const userId = req.session.user.id;
    const { password_atual, nova_password } = req.body;

    if (!nova_password || nova_password.length < 4) {
        return res.send(`<script>alert('Erro: A nova password deve ter pelo menos 4 caracteres.'); window.location.href='/portal';</script>`);
    }

    db.get('SELECT * FROM funcionarios WHERE id = ?', [userId], async (err, user) => {
        if (!user) {
            return res.send(`<script>alert('Utilizador não encontrado.'); window.location.href='/login';</script>`);
        }

        let senhaValida = false;
        if (user.pin && user.pin.startsWith('$2')) {
            senhaValida = await bcrypt.compare(password_atual, user.pin);
        } else {
            senhaValida = (user.pin === password_atual);
        }

        if (!senhaValida) {
            return res.send(`<script>alert('Erro: A password atual está incorreta.'); window.location.href='/portal';</script>`);
        }

        const hashedPin = await bcrypt.hash(nova_password, 10);

        db.run('UPDATE funcionarios SET pin = ? WHERE id = ?', [hashedPin, userId], (err) => {
            if (err) {
                return res.send(`<script>alert('Erro ao atualizar a password.'); window.location.href='/portal';</script>`);
            }

            // Registar nos logs de auditoria
            const detalhesLog = `Utilizador ${req.session.user.username} alterou a sua password com sucesso.`;
            db.run('INSERT INTO logs_alteracoes (funcionario_id, admin_ou_user, acao, detalhes) VALUES (?, ?, ?, ?)',
                [userId, req.session.user.username, 'ALTEROU_PASSWORD', detalhesLog]);

            res.send(`<script>alert('Password alterada com sucesso!'); window.location.href='/portal';</script>`);
        });
    });
});

// --- ÁREA DE GESTÃO / IMPORTAÇÃO (Exclusivo gestor_app) ---
app.get('/admin/importar', apenasAdmin, (req, res) => {
    const filtroFunc = req.query.funcionario ? req.query.funcionario.trim() : '';
    renderImportar(res, { filtroFunc });
});

app.post('/admin/importar', apenasAdmin, async (req, res) => {
    try {
        const dados = JSON.parse(req.body.json_horario);
        const lista = Array.isArray(dados) ? dados : [dados];

        const estatisticas = {}; // Registo por username: { importados: 0, ignorados: 0 }
        const defaultPinHash = await bcrypt.hash('0000', 10);

        const processarItem = (item) => {
            return new Promise((resolve) => {
                const uName = item.username.trim().toLowerCase();
                const nomeCompleto = item.nome_completo || uName;
                const temRefeicao = item.refeicao ? 1 : 0;
                const entradaPrev = item.entrada_prevista;
                const saidaPrev = item.saida_prevista;

                if (!estatisticas[uName]) {
                    estatisticas[uName] = { importados: 0, ignorados: 0 };
                }

                db.get(`SELECT id FROM funcionarios WHERE username = ?`, [uName], (err, func) => {
                    if (!func) {
                        db.run(`INSERT INTO funcionarios (username, nome_completo, pin, primeiro_acesso) VALUES (?, ?, ?, 1)`, 
                            [uName, nomeCompleto, defaultPinHash], function(err) {
                                if (err) {
                                    resolve();
                                    return;
                                }
                                verificarEInserirTurno(this.lastID, uName, item, temRefeicao, entradaPrev, saidaPrev, resolve);
                            });
                    } else {
                        verificarEInserirTurno(func.id, uName, item, temRefeicao, entradaPrev, saidaPrev, resolve);
                    }
                });
            });
        };

        const verificarEInserirTurno = (funcId, uName, item, temRefeicao, entradaPrev, saidaPrev, resolve) => {
            db.get(`SELECT id FROM horarios_previstos WHERE funcionario_id = ? AND data = ? AND entrada_prevista = ?`, 
                [funcId, item.data, entradaPrev], (err, existente) => {
                if (existente) {
                    estatisticas[uName].ignorados++;
                    resolve();
                } else {
                    db.run(`INSERT INTO horarios_previstos (funcionario_id, data, entrada_prevista, saida_prevista, refeicao, pausa_minutos) VALUES (?, ?, ?, ?, ?, ?)`, 
                        [funcId, item.data, entradaPrev, saidaPrev, temRefeicao, item.pausa_minutos || 0], (err) => {
                        if (!err) {
                            estatisticas[uName].importados++;
                        }
                        resolve();
                    });
                }
            });
        };

        // Aguardar o término do processamento de todos os itens do JSON
        await Promise.all(lista.map(item => processarItem(item)));

        // Construir a mensagem detalhada com o resumo por funcionário
        let resumoMsg = "<strong>Escala processada com sucesso! Resumo:</strong><br>";
        for (const [username, stats] of Object.entries(estatisticas)) {
            resumoMsg += `• <strong>@${username}</strong> — 🟢 ${stats.importados} importados | 🟡 ${stats.ignorados} ignorados (duplicados)<br>`;
        }

        renderImportar(res, { mensagem: resumoMsg });

    } catch (e) {
        renderImportar(res, { erro: 'JSON inválido. Verifica a estrutura gerada pela LLM.' });
    }
});

app.post('/admin/horario/apagar/:id', apenasAdmin, (req, res) => {
    db.run('DELETE FROM horarios_previstos WHERE id = ?', [req.params.id], () => {
        res.redirect('/admin/importar');
    });
});

app.post('/admin/horarios/apagar-todos', apenasAdmin, (req, res) => {
    db.run('DELETE FROM horarios_previstos', [], () => {
        res.redirect('/admin/importar');
    });
});

app.post('/admin/horario/editar/:id', apenasAdmin, (req, res) => {
    const { data, entrada_prevista, saida_prevista, refeicao, pausa_minutos } = req.body;
    db.run(
        'UPDATE horarios_previstos SET data = ?, entrada_prevista = ?, saida_prevista = ?, refeicao = ?, pausa_minutos = ? WHERE id = ?',
        [data, entrada_prevista, saida_prevista, refeicao ? 1 : 0, pausa_minutos || 0, req.params.id],
        () => res.redirect('/admin/importar')
    );
});

// --- APAGAR MÚLTIPLOS HORÁRIOS SELECIONADOS ---
app.post('/admin/horarios/apagar-selecionados', apenasAdmin, (req, res) => {
    let { ids_apagar } = req.body;

    if (!ids_apagar) {
        return res.redirect('/admin/importar');
    }

    // Se for selecionado apenas um item, o req.body.ids_apagar vem como string; se forem vários, vem como array.
    const ids = Array.isArray(ids_apagar) ? ids_apagar : [ids_apagar];

    if (ids.length === 0) {
        return res.redirect('/admin/importar');
    }

    // Criar a query dinâmica com placeholders (?, ?, ...)
    const placeholders = ids.map(() => '?').join(',');
    db.run(`DELETE FROM horarios_previstos WHERE id IN (${placeholders})`, ids, (err) => {
        res.redirect('/admin/importar');
    });
});

app.get('/admin/logs', apenasAdmin, (req, res) => {
    db.all(`
        SELECT l.*, f.nome_completo, f.username 
        FROM logs_alteracoes l 
        JOIN funcionarios f ON l.funcionario_id = f.id 
        ORDER BY l.timestamp DESC LIMIT 100
    `, [], (err, logs) => {
        res.render('logs', { logs: logs || [] });
    });
});

// --- PORTAL DO FUNCIONÁRIO ---
app.get('/portal', autenticar, (req, res) => {
    const userId = req.session.user.id;

    db.all('SELECT * FROM picagens WHERE funcionario_id = ? ORDER BY id DESC LIMIT 15', [userId], (err, picagens) => {
        db.all('SELECT * FROM horarios_previstos WHERE funcionario_id = ? ORDER BY data DESC, entrada_prevista DESC LIMIT 15', [userId], (err, previstos) => {
            
            const resumo = (previstos || []).map(hp => {
                const picagensDia = (picagens || []).filter(p => p.timestamp.startsWith(hp.data));
                const entrada = picagensDia.find(p => p.tipo === 'ENTRADA');
                const saida = picagensDia.find(p => p.tipo === 'SAIDA');

                let realStr = "Sem registo completo";
                let desvioMin = 0;
                let desvioFmt = "N/A";

                if (entrada && saida) {
                    const horaEntradaReal = entrada.timestamp.substring(11, 16);
                    const horaSaidaReal = saida.timestamp.substring(11, 16);
                    realStr = `${horaEntradaReal} - ${horaSaidaReal}`;

                    const [hEntPrev, mEntPrev] = hp.entrada_prevista.split(':').map(Number);
                    const [hSaiPrev, mSaiPrev] = hp.saida_prevista.split(':').map(Number);
                    const turnoPassaMeiaNoite = (hSaiPrev * 60 + mSaiPrev) <= (hEntPrev * 60 + mEntPrev);

                    const descontoRefeicao = hp.refeicao === 1 ? 30 : 0;
                    const minPrevistos = calcularMinutosEntre(hp.entrada_prevista, hp.saida_prevista, turnoPassaMeiaNoite) - (hp.pausa_minutos || 0) - descontoRefeicao;
                    const minReais = calcularMinutosEntre(horaEntradaReal, horaSaidaReal, turnoPassaMeiaNoite) - (hp.pausa_minutos || 0) - descontoRefeicao;

                    desvioMin = minReais - minPrevistos;
                    const horas = Math.floor(Math.abs(desvioMin) / 60);
                    const mins = Math.abs(desvioMin) % 60;
                    desvioFmt = `${horas}h ${mins}m`;
                }

                return {
                    data: hp.data,
                    previsto: `${hp.entrada_prevista} - ${hp.saida_prevista} ${hp.refeicao === 1 ? '(Com Refeição)' : '(Sem Refeição)'}`,
                    real: realStr,
                    minutos_desvio: desvioMin,
                    desvio_formatado: desvioFmt
                };
            });

            res.render('portal', { user: req.session.user, picagens: picagens || [], resumo });
        });
    });
});

// --- GESTÃO DE PICAGENS PELO UTILIZADOR (Adicionar, Editar, Apagar) ---
app.post('/portal/adicionar-picagem', autenticar, (req, res) => {
    const { data, tipo, hora } = req.body;
    const userId = req.session.user.id;

    if (!data || !tipo || !hora) {
        return res.send(`<script>alert('Preencha todos os campos para adicionar a picagem.'); window.location.href='/portal';</script>`);
    }

    const timestampCompleto = `${data} ${hora}:00`;

    db.run('INSERT INTO picagens (funcionario_id, tipo, timestamp) VALUES (?, ?, ?)', [userId, tipo, timestampCompleto], function(err) {
        if (err) {
            return res.send(`<script>alert('Erro ao adicionar picagem.'); window.location.href='/portal';</script>`);
        }

        const detalhesLog = `Utilizador ${req.session.user.username} adicionou picagem manual: ${tipo} a ${timestampCompleto}`;
        db.run('INSERT INTO logs_alteracoes (funcionario_id, admin_ou_user, acao, detalhes) VALUES (?, ?, ?, ?)',
            [userId, req.session.user.username, 'ADICIONOU_PICAGEM', detalhesLog]);

        res.send(`<script>alert('Picagem adicionada com sucesso!'); window.location.href='/portal';</script>`);
    });
});

app.post('/portal/editar-picagem', autenticar, (req, res) => {
    const { picagem_id, novo_tipo, nova_hora } = req.body;
    const userId = req.session.user.id;

    db.get('SELECT * FROM picagens WHERE id = ? AND funcionario_id = ?', [picagem_id, userId], (err, picagem) => {
        if (!picagem) {
            return res.send(`<script>alert('Erro: Picagem não encontrada ou sem permissão.'); window.location.href='/portal';</script>`);
        }

        const dataOriginal = picagem.timestamp.split(' ')[0];
        const novoTimestamp = `${dataOriginal} ${nova_hora}:00`;

        db.run('UPDATE picagens SET tipo = ?, timestamp = ? WHERE id = ?', [novo_tipo, novoTimestamp, picagem_id], (err) => {
            if (err) {
                return res.send(`<script>alert('Erro ao atualizar picagem.'); window.location.href='/portal';</script>`);
            }

            const detalhesLog = `Utilizador ${req.session.user.username} alterou picagem ID ${picagem_id} de '${picagem.tipo} (${picagem.timestamp})' para '${novo_tipo} (${novoTimestamp})'`;
            db.run('INSERT INTO logs_alteracoes (funcionario_id, admin_ou_user, acao, detalhes) VALUES (?, ?, ?, ?)',
                [userId, req.session.user.username, 'EDITOU_PICAGEM', detalhesLog]);

            res.send(`<script>alert('Picagem atualizada com sucesso!'); window.location.href='/portal';</script>`);
        });
    });
});

app.post('/portal/apagar-picagem', autenticar, (req, res) => {
    const { picagem_id } = req.body;
    const userId = req.session.user.id;

    db.get('SELECT * FROM picagens WHERE id = ? AND funcionario_id = ?', [picagem_id, userId], (err, picagem) => {
        if (!picagem) {
            return res.send(`<script>alert('Erro: Picagem não encontrada ou sem permissão.'); window.location.href='/portal';</script>`);
        }

        db.run('DELETE FROM picagens WHERE id = ?', [picagem_id], (err) => {
            if (err) {
                return res.send(`<script>alert('Erro ao apagar picagem.'); window.location.href='/portal';</script>`);
            }

            const detalhesLog = `Utilizador ${req.session.user.username} apagou picagem ID ${picagem_id} (${picagem.tipo} - ${picagem.timestamp})`;
            db.run('INSERT INTO logs_alteracoes (funcionario_id, admin_ou_user, acao, detalhes) VALUES (?, ?, ?, ?)',
                [userId, req.session.user.username, 'APAGOU_PICAGEM', detalhesLog]);

            res.send(`<script>alert('Picagem apagada com sucesso!'); window.location.href='/portal';</script>`);
        });
    });
});

// --- VALIDAÇÕES E FEEDBACK INSTANTÂNEO DE PICAGEM ---
app.post('/picar', autenticar, (req, res) => {
    const { tipo } = req.body;
    const userId = req.session.user.id;
    
    const agoraCompleto = new Date();
    const dataHoje = agoraCompleto.toISOString().split('T')[0];
    const horaAtualStr = agoraCompleto.toTimeString().substring(0, 5);
    const timestampCompleto = agoraCompleto.toISOString().replace('T', ' ').substring(0, 19);

    db.get('SELECT * FROM horarios_previstos WHERE funcionario_id = ? AND data = ?', [userId, dataHoje], (err, horarioPrevisto) => {
        db.all('SELECT * FROM picagens WHERE funcionario_id = ? AND timestamp LIKE ? ORDER BY id DESC', [userId, `${dataHoje}%`], (err, picagensHoje) => {
            
            const ultimaPicagem = picagensHoje && picagensHoje.length > 0 ? picagensHoje[0] : null;

            if (tipo === 'SAIDA') {
                if (!ultimaPicagem || ultimaPicagem.tipo === 'SAIDA') {
                    return res.send(`<script>alert('Erro: Não podes registar Saída sem teres registado uma Entrada primeiro!'); window.location.href='/portal';</script>`);
                }
            }

            if (tipo === 'ENTRADA') {
                if (ultimaPicagem && ultimaPicagem.tipo === 'ENTRADA') {
                    return res.send(`<script>alert('Erro: Já tens uma Entrada registada sem Saída correspondente!'); window.location.href='/portal';</script>`);
                }

                if (horarioPrevisto) {
                    const [hPrev, mPrev] = horarioPrevisto.entrada_prevista.split(':').map(Number);
                    const [hAtu, mAtu] = horaAtualStr.split(':').map(Number);

                    let minPrevistos = hPrev * 60 + mPrev;
                    let minAtuais = hAtu * 60 + mAtu;

                    if (minAtuais < (minPrevistos - 10)) {
                        return res.send(`<script>alert('Erro: Só podes picar a entrada até 10 minutos antes da tua hora prevista (${horarioPrevisto.entrada_prevista}).'); window.location.href='/portal';</script>`);
                    }
                }
            }

            let mensagemFeedback = `Picagem de ${tipo} registada com sucesso às ${horaAtualStr}!`;

            if (tipo === 'ENTRADA' && horarioPrevisto) {
                const [hPrev, mPrev] = horarioPrevisto.entrada_prevista.split(':').map(Number);
                const [hAtu, mAtu] = horaAtualStr.split(':').map(Number);
                const totalMinPrev = hPrev * 60 + mPrev;
                const totalMinAtu = hAtu * 60 + mAtu;
                const diferenca = totalMinAtu - totalMinPrev;

                if (diferenca > 0) {
                    mensagemFeedback = `Entrada registada! Chegaste ${diferenca} minutos atrasado.`;
                } else if (diferenca < 0) {
                    mensagemFeedback = `Entrada registada! Chegaste ${Math.abs(diferenca)} minutos adiantado.`;
                } else {
                    mensagemFeedback = `Entrada registada exatamente a horas!`;
                }
            }

            if (tipo === 'SAIDA' && horarioPrevisto && ultimaPicagem) {
                const horaEntradaReal = ultimaPicagem.timestamp.substring(11, 16);
                const [hEntPrev, mEntPrev] = horarioPrevisto.entrada_prevista.split(':').map(Number);
                const [hSaiPrev, mSaiPrev] = horarioPrevisto.saida_prevista.split(':').map(Number);
                const turnoPassaMeiaNoite = (hSaiPrev * 60 + mSaiPrev) <= (hEntPrev * 60 + mEntPrev);

                const descontoRefeicao = horarioPrevisto.refeicao === 1 ? 30 : 0;
                const minPrevistos = calcularMinutosEntre(horarioPrevisto.entrada_prevista, horarioPrevisto.saida_prevista, turnoPassaMeiaNoite) - (horarioPrevisto.pausa_minutos || 0) - descontoRefeicao;
                const minReais = calcularMinutosEntre(horaEntradaReal, horaAtualStr, turnoPassaMeiaNoite) - (horarioPrevisto.pausa_minutos || 0) - descontoRefeicao;
                
                const desvioMin = minReais - minPrevistos;

                if (desvioMin > 0) {
                    const h = Math.floor(desvioMin / 60);
                    const m = desvioMin % 60;
                    mensagemFeedback = `Saída registada! Ficaste ${h > 0 ? h + 'h ' : ''}${m}m a mais (Horas Extra).`;
                } else if (desvioMin < 0) {
                    const h = Math.floor(Math.abs(desvioMin) / 60);
                    const m = Math.abs(desvioMin) % 60;
                    mensagemFeedback = `Saída registada! Saíste ${h > 0 ? h + 'h ' : ''}${m}m mais cedo (Horas em falta).`;
                } else {
                    mensagemFeedback = `Saída registada! Cumpriste exatamente o horário previsto.`;
                }
            }

            db.run('INSERT INTO picagens (funcionario_id, tipo, timestamp) VALUES (?, ?, ?)', [userId, tipo, timestampCompleto], () => {
                res.send(`<script>alert('${mensagemFeedback}'); window.location.href='/portal';</script>`);
            });
        });
    });
});

// --- EXPORTAÇÃO DE HORAS INDIVIDUAL (Ciclo 26 a 26) ---
app.get('/exportar-horas', autenticar, (req, res) => {
    const isAdm = req.session.user.username === 'gestor_app';
    const funcionarioId = (isAdm && req.query.funcionario_id) ? req.query.funcionario_id : req.session.user.id;

    const hoje = new Date();
    const ano = parseInt(req.query.ano) || hoje.getFullYear();
    const mes = parseInt(req.query.mes) || (hoje.getMonth() + 1);

    const mesAnterior = mes === 1 ? 12 : mes - 1;
    const anoAnterior = mes === 1 ? ano - 1 : ano;

    const dataInicio = `${anoAnterior}-${String(mesAnterior).padStart(2, '0')}-26`;
    const dataFim = `${ano}-${String(mes).padStart(2, '0')}-26`;

    db.get('SELECT * FROM funcionarios WHERE id = ?', [funcionarioId], (err, func) => {
        if (!func) return res.status(404).send("Funcionário não encontrado.");

        db.all(`
            SELECT h.* FROM horarios_previstos h 
            WHERE h.funcionario_id = ? AND h.data BETWEEN ? AND ?
            ORDER BY h.data ASC, h.entrada_prevista ASC
        `, [funcionarioId, dataInicio, dataFim], (err, horarios) => {
            
            db.all(`
                SELECT * FROM picagens 
                WHERE funcionario_id = ? AND timestamp >= ? AND timestamp <= ?
            `, [funcionarioId, `${dataInicio} 00:00:00`, `${dataFim} 23:59:59`], (err, picagens) => {

                let csvContent = `Relatorio de Horas - ${func.nome_completo} (@${func.username})\n`;
                csvContent += `Periodo: ${dataInicio} a ${dataFim}\n\n`;
                csvContent += "Data;Entrada Prevista;Saida Prevista;Entrada Real;Saida Real;Refeicao;Saldo (Horas)\n";

                (horarios || []).forEach(hp => {
                    const picagensDia = (picagens || []).filter(p => p.timestamp.startsWith(hp.data));
                    const entrada = picagensDia.find(p => p.tipo === 'ENTRADA');
                    const saida = picagensDia.find(p => p.tipo === 'SAIDA');

                    let realEntrada = "-";
                    let realSaida = "-";
                    let desvioFmt = "Falta Registo";

                    if (entrada && saida) {
                        realEntrada = entrada.timestamp.substring(11, 16);
                        realSaida = saida.timestamp.substring(11, 16);

                        const [hEntPrev, mEntPrev] = hp.entrada_prevista.split(':').map(Number);
                        const [hSaiPrev, mSaiPrev] = hp.saida_prevista.split(':').map(Number);
                        const turnoPassaMeiaNoite = (hSaiPrev * 60 + mSaiPrev) <= (hEntPrev * 60 + mEntPrev);

                        const descontoRefeicao = hp.refeicao === 1 ? 30 : 0;
                        const minPrevistos = calcularMinutosEntre(hp.entrada_prevista, hp.saida_prevista, turnoPassaMeiaNoite) - (hp.pausa_minutos || 0) - descontoRefeicao;
                        const minReais = calcularMinutosEntre(realEntrada, realSaida, turnoPassaMeiaNoite) - (hp.pausa_minutos || 0) - descontoRefeicao;

                        const desvioMin = minReais - minPrevistos;
                        const sinal = desvioMin > 0 ? '+' : (desvioMin < 0 ? '-' : '');
                        const horas = Math.floor(Math.abs(desvioMin) / 60);
                        const mins = Math.abs(desvioMin) % 60;
                        desvioFmt = `${sinal}${horas}h ${mins}m`;
                    }

                    const refeicaoStr = hp.refeicao === 1 ? 'Sim' : 'Nao';
                    csvContent += `"${hp.data}";"${hp.entrada_prevista}";"${hp.saida_prevista}";"${realEntrada}";"${realSaida}";"${refeicaoStr}";"${desvioFmt}"\n`;
                });

                res.header('Content-Type', 'text/csv; charset=utf-8');
                res.attachment(`relatorio_${func.username}_${dataInicio}_a_${dataFim}.csv`);
                res.send('\uFEFF' + csvContent);
            });
        });
    });
});

app.get('/logout', (req, res) => {
    req.session.destroy();
    res.redirect('/login');
});

const PORT = process.env.PORT || 3009;
app.listen(PORT, () => console.log(`Servidor de pé na porta ${PORT}`));