const path = require('path');
const fs = require('fs');

const MODULOS_LIB_OBRIGATORIOS = [
    'lib/sefaz-nfe-consulta-protocolo-urls.js',
    'lib/sefaz-situacao-protocolo.js',
    'lib/sefaz-consulta-limiter.js',
];
for (const rel of MODULOS_LIB_OBRIGATORIOS) {
    if (!fs.existsSync(path.join(__dirname, rel))) {
        console.error(`\n[ERRO] Arquivo obrigatório ausente: ${rel}`);
        console.error(
            'A pasta lib/ não está instalada. Atualize com o ZIP completo da release ou copie lib/ do GitHub (consulta_nfe).\n'
        );
        process.exit(1);
    }
}

const express = require('express');
const mysql = require('mysql2/promise');
const axios = require('axios');
const AdmZip = require('adm-zip');
const { AsyncLocalStorage } = require('node:async_hooks');
const {
    consultarXmlPorChave,
    consultarXmlCtePorChave,
    extrairChavesCteDeXmlNfe,
    consultarStatusPorChave,
    ErroConsultaSefazProtocolo,
    diagnosticarCertificados,
    listarCertificadosParaUI,
    formatarErroRespostaSefaz,
} = require('./sefaz-service');
const { criarLimitador, formatarRetryEm } = require('./lib/sefaz-consulta-limiter');

const limitadorConsultaProtocoloNfe = criarLimitador();
const { extrairDadosNFe } = require('./nfe-parser');
const registerConfNfRoutes = require('./confnf-api');
const registerMixFornecedorRoutes = require('./mix-fornecedor-api');
const {
    registerAuthRoutes,
    installAuthGate,
    cnpjEfetivo,
    cnpjDaSessao,
    atualizarServidorSessao,
} = require('./auth-erp');
let xml2js;
try {
    xml2js = require('xml2js');
} catch (error) {
    console.error('AVISO: xml2js não está instalado. Execute: npm install xml2js');
    console.error('A funcionalidade de detalhamento de NF-e não estará disponível até que o módulo seja instalado.');
}
require('dotenv').config({ path: path.join(__dirname, '.env'), override: true });

let updater = null;
try {
    updater = require('./updater');
} catch (e) {
    console.warn('[INFO] Modulo updater nao encontrado. Auto-update desativado.');
}

const app = express();
// Aumentar limite para XMLs grandes (100mb)
app.use(express.json({ limit: '100mb' }));
app.use(express.text({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
const PORT = process.env.PORT || 3000;
const UPDATE_TOKEN_ADMIN = process.env.UPDATE_ADMIN_TOKEN || '';

// ============================================
// GERENCIAMENTO DE MÚLTIPLOS SERVIDORES
// ============================================

// Objeto para armazenar os pools de conexão
const serverPools = {};
const serverConfigs = {};
let currentServer = null;
const sacAls = new AsyncLocalStorage();

// Função para carregar configurações dos servidores do .env
function carregarServidores() {
    const serversEnv = process.env.SERVERS;
    
    if (serversEnv) {
        // Novo formato com múltiplos servidores
        const serverIds = serversEnv.split(',').map(s => s.trim());
        
        serverIds.forEach(serverId => {
            const config = {
                id: serverId,
                name: process.env[`SERVER_${serverId}_NAME`] || serverId,
                host: process.env[`SERVER_${serverId}_HOST`] || 'localhost',
                user: process.env[`SERVER_${serverId}_USER`] || 'root',
                password: process.env[`SERVER_${serverId}_PASSWORD`] || 'root',
                database: process.env[`SERVER_${serverId}_DATABASE`] || 'sac',
                connectionLimit: Number(process.env[`SERVER_${serverId}_CONNECTION_LIMIT`]) || 5
            };
            
            serverConfigs[serverId] = config;
            
            // Criar pool para este servidor
            serverPools[serverId] = mysql.createPool({
                host: config.host,
                user: config.user,
                password: config.password,
                database: config.database,
                waitForConnections: true,
                connectionLimit: config.connectionLimit,
                connectTimeout: 15000,
                timezone: 'Z',
                enableKeepAlive: true,
                keepAliveInitialDelay: 0
            });
            
            console.log(`[INFO] Servidor configurado: ${config.name} (${serverId})`);
        });
        
        // Definir servidor padrão
        currentServer = process.env.DEFAULT_SERVER || serverIds[0];
    } else {
        // Formato legado (compatibilidade com configuração antiga)
        const config = {
            id: 'default',
            name: 'Servidor Padrão',
            host: process.env.DB_HOST || 'localhost',
            user: process.env.DB_USER || 'root',
            password: process.env.DB_PASSWORD || 'root',
            database: process.env.DB_NAME || 'sac',
            connectionLimit: Number(process.env.DB_CONNECTION_LIMIT) || 5
        };
        
        serverConfigs['default'] = config;
        
        serverPools['default'] = mysql.createPool({
            host: config.host,
            user: config.user,
            password: config.password,
            database: config.database,
            waitForConnections: true,
            connectionLimit: config.connectionLimit,
            connectTimeout: 15000,
            timezone: 'Z',
            enableKeepAlive: true,
            keepAliveInitialDelay: 0
        });
        
        currentServer = 'default';
        console.log('[INFO] Usando configuração legada (servidor único)');
    }
    
    console.log(`[INFO] Servidor padrão: ${currentServer}`);
}

/**
 * Expõe desconto/ODA com chaves estáveis para o front (detalhes.html).
 * mysql2 pode devolver nomes em maiúsculas/minúsculas variadas; aliases ic_* (quando usados no SELECT) têm prioridade.
 */
function normalizarCamposItemcompParaFront(row) {
    if (!row || typeof row !== 'object') return;
    const keys = Object.keys(row);
    const getFirst = (cands) => {
        for (const c of cands) {
            const k = keys.find((x) => x.toLowerCase() === c.toLowerCase());
            if (k === undefined) continue;
            const v = row[k];
            if (v !== undefined && v !== null && v !== '') return v;
            if (v === 0 || v === 0n) return v;
        }
        return undefined;
    };
    let desc =
        row.ic_desconto ??
        row.ic_DESCONTO ??
        getFirst(['desconto', 'DESCONTO', 'desc_unit', 'DESC_UNIT', 'DESC_UNI', 'desc_uni', 'vlr_desc', 'VLR_DESC']);
    if (desc === undefined) {
        for (const k of keys) {
            const kl = k.toLowerCase();
            if (kl.includes('descricao') && !kl.includes('descont')) continue;
            if (
                kl === 'desconto' ||
                (kl.includes('descont') && !kl.includes('desoner')) ||
                /^desc[_]?unit|^vlr[_]?desc/i.test(kl)
            ) {
                const v = row[k];
                if (v !== undefined && v !== null && v !== '') {
                    desc = v;
                    break;
                }
                if (v === 0 || v === 0n) {
                    desc = v;
                    break;
                }
            }
        }
    }
    let odaVal = row.ic_oda ?? row.ic_ODA ?? getFirst(['ODA', 'oda', 'Oda']);
    if (odaVal === undefined) {
        for (const k of keys) {
            if (k.toLowerCase() === 'oda' || /^oda[_]/i.test(k)) {
                const v = row[k];
                if (v !== undefined && v !== null && v !== '') {
                    odaVal = v;
                    break;
                }
                if (v === 0 || v === 0n) {
                    odaVal = v;
                    break;
                }
            }
        }
    }
    if (desc !== undefined && desc !== null) {
        row.desconto = desc;
        row.DESCONTO = desc;
    }
    if (odaVal !== undefined && odaVal !== null) {
        row.ODA = odaVal;
        row.oda = odaVal;
    }
}

function obterServidor(serverId) {
    if (serverId != null && String(serverId).trim() !== '') {
        const id = String(serverId).trim();
        if (!serverPools[id]) return null;
        return { id, name: serverConfigs[id].name, pool: serverPools[id] };
    }
    const store = sacAls.getStore();
    const id = (store && store.serverId) || currentServer;
    if (!id || !serverPools[id]) return null;
    return { id, name: serverConfigs[id].name, pool: serverPools[id] };
}

function getPool(serverId = null) {
    const s = obterServidor(serverId);
    if (!s) throw new Error(`Servidor não encontrado: ${serverId || currentServer}`);
    return s.pool;
}

function listarServidoresPublico() {
    return Object.keys(serverConfigs).map((id) => ({
        id,
        name: serverConfigs[id].name
    }));
}

function bindServer(serverId, next) {
    if (serverId && serverPools[serverId]) {
        return sacAls.run({ serverId }, next);
    }
    return next();
}

// Carregar servidores ao iniciar
carregarServidores();

/** Login/favicon/servidores respondem antes do gate de sessão (primeira camada da pilha). */
app.use((req, res, next) => {
    let p = String(req.originalUrl || req.url || req.path || '').split('?')[0];
    if (!p.startsWith('/')) p = `/${p}`;
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    if (req.method === 'GET' && (p === '/favicon.png' || p === '/favicon.ico')) {
        return res.sendFile(path.join(__dirname, 'favicon.png'));
    }
    if (req.method === 'GET' && p === '/logo-lumi.png') {
        return res.sendFile(path.join(__dirname, 'logo-lumi.png'));
    }
    if (req.method === 'GET' && p === '/api/auth/servidores') {
        const lista = Object.keys(serverConfigs).map((id) => ({
            id,
            name: serverConfigs[id].name,
        }));
        const v = String(process.env.NFE_PULAR_LOGIN || '').trim().toLowerCase();
        return res.json({
            servidores: lista,
            atual: currentServer || '',
            pularLogin: v === '1' || v === 'true' || v === 'sim' || v === 'yes',
        });
    }
    return next();
});

// Pool segue o servidor da sessão (JWT) nesta requisição; senão o DEFAULT_SERVER.
const pool = new Proxy({}, {
    get(_t, prop) {
        const p = getPool();
        const val = p[prop];
        return typeof val === 'function' ? val.bind(p) : val;
    }
});

const CONFN_DB_NAME = process.env.CONFNF_DB_NAME || 'confnf';
let confnfPool = null;
{
    const host = String(process.env.CONFNF_HOST || '').trim();
    if (host) {
        confnfPool = mysql.createPool({
            host,
            port: Number(process.env.CONFNF_PORT) || 3306,
            user: process.env.CONFNF_USER || 'root',
            password: process.env.CONFNF_PASSWORD || '',
            database: CONFN_DB_NAME,
            waitForConnections: true,
            connectionLimit: Number(process.env.CONFNF_CONNECTION_LIMIT) || 5,
            connectTimeout: 4000,
            timezone: 'Z',
            enableKeepAlive: true,
            keepAliveInitialDelay: 0
        });
        console.log(`[INFO] Banco ConfNF em servidor separado: ${host}:${process.env.CONFNF_PORT || 3306}/${CONFN_DB_NAME}`);
    } else {
        console.log('[INFO] CONFNF_HOST não definido — ConfNF usa o mesmo MySQL do SAC (schema confnf).');
    }
}

function getConfNfPool() {
    return confnfPool || getPool();
}

const authOpts = {
    getPool,
    obterServidor,
    bindServer,
    listarServidores: listarServidoresPublico,
    onServidorEscolhido: (id) => {
        if (id && serverPools[id]) currentServer = id;
    },
};
registerAuthRoutes(app, authOpts);

registerConfNfRoutes(app, {
    getPool,
    getConfNfPool,
    xml2js
});

// Função para testar conexão com o banco de dados
async function testarConexao(serverId = null) {
    const targetPool = serverId ? getPool(serverId) : pool;
    const config = serverConfigs[serverId || currentServer];
    
    try {
        const connection = await targetPool.getConnection();
        await connection.ping();
        connection.release();
        console.log(`[INFO] Conexão com o servidor "${config.name}" estabelecida com sucesso!`);
        console.log(`[INFO] Host: ${config.host}`);
        console.log(`[INFO] Database: ${config.database}`);
        return true;
    } catch (error) {
        console.error('\n==================================================');
        console.error(`  ERRO DE CONEXÃO COM O SERVIDOR: ${config.name}`);
        console.error('==================================================\n');
        console.error('Detalhes do erro:');
        console.error(`  Código: ${error.code || 'DESCONHECIDO'}`);
        console.error(`  Mensagem: ${error.message || 'Sem mensagem'}`);
        console.error('\nPossíveis causas:');
        console.error('  1. MySQL/MariaDB não está rodando');
        console.error('  2. Credenciais incorretas no arquivo .env');
        console.error('  3. Host/porta incorretos');
        console.error('  4. Banco de dados não existe');
        console.error('  5. Firewall bloqueando a conexão');
        console.error('\nVerifique:');
        console.error(`  - Arquivo .env existe e está configurado?`);
        console.error(`  - HOST: ${config.host}`);
        console.error(`  - USER: ${config.user}`);
        console.error(`  - DATABASE: ${config.database}`);
        console.error(`  - PASSWORD: ${config.password ? '*** (configurado)' : '(não configurado)'}`);
        console.error('\n==================================================\n');
        return false;
    }
}

const DANFE_API_KEY = process.env.DANFE_API_KEY || 'bc045b03-cf17-488c-a03a-e0b716dfe377';
const DANFE_API_URL = process.env.DANFE_API_URL || 'https://api.meudanfe.com.br/v2';

const danfeClient = axios.create({
    baseURL: DANFE_API_URL,
    headers: {
        'api-key': DANFE_API_KEY,
        'Content-Type': 'application/json'
    },
    timeout: 20000
});

function montarExpressaoData(campo = 'EMISSAO') {
    return `
        COALESCE(
            STR_TO_DATE(REPLACE(${campo}, 'T', ' '), '%Y-%m-%d %H:%i:%s'),
            STR_TO_DATE(${campo}, '%Y-%m-%d %H:%i:%s'),
            STR_TO_DATE(${campo}, '%Y-%m-%d'),
            STR_TO_DATE(${campo}, '%d/%m/%Y %H:%i:%s'),
            STR_TO_DATE(${campo}, '%d/%m/%Y'),
            STR_TO_DATE(${campo}, '%Y/%m/%d %H:%i:%s'),
            STR_TO_DATE(${campo}, '%Y/%m/%d'),
            STR_TO_DATE(${campo}, '%d-%m-%Y %H:%i:%s'),
            STR_TO_DATE(${campo}, '%d-%m-%Y'),
            STR_TO_DATE(${campo}, '%Y%m%d%H%i%s'),
            STR_TO_DATE(${campo}, '%Y%m%d')
        )
    `;
}

const DATA_EMISSAO_EXPR = montarExpressaoData('n.EMISSAO');

/**
 * Registro de nfe_xml sem chave/XML não tem dado nenhum para mostrar e ainda faz o JOIN
 * com compra casar chave vazia com várias compras, repetindo a mesma linha em branco.
 */
const FILTROS_XML_PRESENTE = [
    "TRIM(COALESCE(n.CHAVE, '')) <> ''",
    "LENGTH(COALESCE(n.XML, '')) > 0"
];

registerMixFornecedorRoutes(app, {
    getPool,
    xml2js,
    dataEmissaoExpr: DATA_EMISSAO_EXPR
});

const registerAgendaRecebimentoRoutes = require('./modulos/agenda-recebimento');
registerAgendaRecebimentoRoutes(app, {
    getPool,
    getConfNfPool,
    xml2js,
    cnpjEfetivo,
});

/**
 * Expressão SQL: CNPJ ou CPF do destinatário lido dentro de <dest>...</dest>.
 * Não usar o último <CNPJ> do XML inteiro — após <dest> costuma existir <infRespTec><CNPJ>, que quebraria o JOIN com ESTAB.
 */
function exprXmlDestDocumento(campoXml = 'n.XML') {
    const blocoDest = `SUBSTRING_INDEX(SUBSTRING_INDEX(${campoXml}, '<dest>', -1), '</dest>', 1)`;
    const cnpj = `NULLIF(TRIM(SUBSTRING_INDEX(SUBSTRING_INDEX(${blocoDest}, '<CNPJ>', -1), '</CNPJ>', 1)), '')`;
    const cpf = `NULLIF(TRIM(SUBSTRING_INDEX(SUBSTRING_INDEX(${blocoDest}, '<CPF>', -1), '</CPF>', 1)), '')`;
    return `COALESCE(${cnpj}, ${cpf})`;
}

const XML_DEST_DOCUMENTO_EXPR = exprXmlDestDocumento('n.XML');

/** CNPJ/CPF só dígitos em expressão SQL. */
function sqlSoDigitos(expr) {
    return `REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${expr}, ''), '.', ''), '/', ''), '-', ''), ' ', '')`;
}

/**
 * Estabelecimento da NF no SAC: nfe_xml.ESTAB (mesma regra de /api/nfe/buscar).
 * Fallback: compra.ESTAB ou destinatário no XML quando ESTAB estiver vazio.
 */
const ESTAB_NF_DOC_SQL = `COALESCE(
    NULLIF(TRIM(COALESCE(n.ESTAB, '')), ''),
    NULLIF(TRIM(COALESCE(c.ESTAB, '')), ''),
    ${XML_DEST_DOCUMENTO_EXPR}
)`;
const ESTAB_NF_DIGITS_SQL = sqlSoDigitos(ESTAB_NF_DOC_SQL);
const ESTAB_JOIN_E_ON = `${sqlSoDigitos('e.CNPJ')} = ${ESTAB_NF_DIGITS_SQL}`;

function normalizarData(data) {
    if (!data) return null;
    if (/\d{4}-\d{2}-\d{2}/.test(data)) {
        return data;
    }
    const partes = data.split('/');
    if (partes.length !== 3) return null;
    const [dia, mes, ano] = partes.map((p) => p.padStart(2, '0'));
    return `${ano}-${mes}-${dia}`;
}

/** Normaliza CNPJ/CPF para apenas dígitos (para comparação consistente com ESTAB). */
function normalizarCnpjApenasDigitos(valor) {
    if (valor == null || typeof valor !== 'string') return '';
    return valor.replace(/\D/g, '').trim();
}

async function gerarDanfeViaXml(chave) {
    try {
        const [rows] = await pool.query(
            'SELECT XML FROM nfe_xml WHERE CHAVE = ? LIMIT 1',
            [chave]
        );
        const xml = rows?.[0]?.XML;
        if (!xml) {
            return null;
        }
        const response = await danfeClient.post(
            '/fd/convert/xml-to-da',
            xml,
            {
                headers: {
                    'Content-Type': 'text/plain'
                }
            }
        );
        const base64Pdf = response?.data?.data;
        if (!base64Pdf) {
            return null;
        }
        return {
            buffer: Buffer.from(base64Pdf, 'base64'),
            filename: response?.data?.name || `danfe-${chave}.pdf`
        };
    } catch (error) {
        console.error('Erro ao converter DANFE via XML:', error?.response?.data || error.message);
        return null;
    }
}

const DANFE_LOTE_MAX = Math.min(Math.max(Number(process.env.DANFE_LOTE_MAX || 80), 1), 200);
const DANFE_LOTE_CONCORRENCIA = Math.min(Math.max(Number(process.env.DANFE_LOTE_CONCORRENCIA || 3), 1), 8);

async function obterPdfDanfePorChave(chave) {
    const conversao = await gerarDanfeViaXml(chave);
    if (conversao?.buffer) return conversao;

    try {
        await danfeClient.put(`/fd/add/${chave}`);
    } catch (error) {
        const status = error?.response?.status;
        if (status !== 409 && status !== 422) {
            const detalhe = error?.response?.data || error.message;
            throw new Error(`Falha ao preparar DANFE na API externa (${detalhe}).`);
        }
    }

    try {
        const pdfResponse = await danfeClient.get(`/fd/get/da/${chave}`, {
            responseType: 'arraybuffer',
            headers: { Accept: 'application/pdf' }
        });
        return {
            buffer: Buffer.from(pdfResponse.data),
            filename: `danfe-${chave}.pdf`
        };
    } catch (error) {
        const status = error?.response?.status;
        if (status === 404) throw new Error('DANFE não encontrado na API externa.');
        throw new Error(error?.response?.data?.error || error.message || 'Falha ao gerar DANFE.');
    }
}

async function mapearComLimite(itens, limite, fn) {
    const saida = new Array(itens.length);
    let indice = 0;
    async function trabalhador() {
        while (indice < itens.length) {
            const atual = indice++;
            saida[atual] = await fn(itens[atual], atual);
        }
    }
    const n = Math.min(Math.max(1, limite), itens.length || 1);
    await Promise.all(Array.from({ length: n }, trabalhador));
    return saida;
}

async function gerarDacteViaXml(xml, chaveCte) {
    if (!DANFE_API_KEY || !xml) return null;
    try {
        const response = await danfeClient.post(
            '/fd/convert/xml-to-da',
            xml,
            { headers: { 'Content-Type': 'text/plain' } }
        );
        const base64Pdf = response?.data?.data;
        if (!base64Pdf) return null;
        return {
            buffer: Buffer.from(base64Pdf, 'base64'),
            filename: response?.data?.name || `dacte-${chaveCte}.pdf`
        };
    } catch (error) {
        console.error('Erro ao converter DACTE via XML:', error?.response?.data || error.message);
        return null;
    }
}

// Rota para obter contagem por status da compra
app.get('/status-compra-contagem', async (req, res) => {
    const { data_inicial, data_final, estabelecimento, tipo_nf } = req.query;
    const inicio = normalizarData(data_inicial);
    const fim = normalizarData(data_final);

    if (!inicio || !fim) {
        return res.status(400).json({ error: 'Informe datas válidas.' });
    }

    const filtros = [
        `DATE(${DATA_EMISSAO_EXPR}) BETWEEN ? AND ?`,
        'n.SITNFE = 1',
        ...FILTROS_XML_PRESENTE
    ];
    const valores = [inicio, fim];

    // Filtro por tipo de NF
    if (tipo_nf !== undefined && tipo_nf !== '' && tipo_nf !== null) {
        filtros.push("SUBSTRING_INDEX(SUBSTRING_INDEX(n.XML, '<tpNF>', -1), '</tpNF>', 1) = ?");
        valores.push(tipo_nf);
    }

    // Filtro por estabelecimento (igual à rota /consulta, usando CNPJ da tabela ESTAB associado)
    const estabelecimentoFiltrar = cnpjEfetivo(req, estabelecimento);
    if (estabelecimentoFiltrar) {
        filtros.push(`${ESTAB_NF_DIGITS_SQL} = ?`);
        valores.push(estabelecimentoFiltrar);
    }

    try {
        // Query separada para cada status para maior precisão
        const baseWhere = filtros.join(' AND ');
        
        // Total geral
        const [totalRows] = await pool.query(`
            SELECT COUNT(*) AS quantidade
            FROM nfe_xml n
            LEFT JOIN compra c ON c.CHAVE_NFE = n.CHAVE
            LEFT JOIN ESTAB e ON ${ESTAB_JOIN_E_ON}
            WHERE ${baseWhere}
        `, valores);
        
        // Pendentes (não lançadas)
        const [pendenteRows] = await pool.query(`
            SELECT COUNT(*) AS quantidade
            FROM nfe_xml n
            LEFT JOIN compra c ON c.CHAVE_NFE = n.CHAVE
            LEFT JOIN ESTAB e ON ${ESTAB_JOIN_E_ON}
            WHERE ${baseWhere} AND c.CHAVE_NFE IS NULL
        `, valores);
        
        // Status 0 - Não Conferida
        const [status0Rows] = await pool.query(`
            SELECT COUNT(*) AS quantidade
            FROM nfe_xml n
            INNER JOIN compra c ON c.CHAVE_NFE = n.CHAVE AND CAST(c.STATUS AS UNSIGNED) = 0
            LEFT JOIN ESTAB e ON ${ESTAB_JOIN_E_ON}
            WHERE ${baseWhere}
        `, valores);
        
        // Status 1 - Em Conferência
        const [status1Rows] = await pool.query(`
            SELECT COUNT(*) AS quantidade
            FROM nfe_xml n
            INNER JOIN compra c ON c.CHAVE_NFE = n.CHAVE AND CAST(c.STATUS AS UNSIGNED) = 1
            LEFT JOIN ESTAB e ON ${ESTAB_JOIN_E_ON}
            WHERE ${baseWhere}
        `, valores);
        
        // Status 2 - Na Recepção
        const [status2Rows] = await pool.query(`
            SELECT COUNT(*) AS quantidade
            FROM nfe_xml n
            INNER JOIN compra c ON c.CHAVE_NFE = n.CHAVE AND CAST(c.STATUS AS UNSIGNED) = 2
            LEFT JOIN ESTAB e ON ${ESTAB_JOIN_E_ON}
            WHERE ${baseWhere}
        `, valores);
        
        // Status 3 - Com Divergência
        const [status3Rows] = await pool.query(`
            SELECT COUNT(*) AS quantidade
            FROM nfe_xml n
            INNER JOIN compra c ON c.CHAVE_NFE = n.CHAVE AND CAST(c.STATUS AS UNSIGNED) = 3
            LEFT JOIN ESTAB e ON ${ESTAB_JOIN_E_ON}
            WHERE ${baseWhere}
        `, valores);
        
        // Status 4 - NF Recebida
        const [status4Rows] = await pool.query(`
            SELECT COUNT(*) AS quantidade
            FROM nfe_xml n
            INNER JOIN compra c ON c.CHAVE_NFE = n.CHAVE AND CAST(c.STATUS AS UNSIGNED) = 4
            LEFT JOIN ESTAB e ON ${ESTAB_JOIN_E_ON}
            WHERE ${baseWhere}
        `, valores);
        
        // Montar objeto com as contagens
        const contagens = {
            total: parseInt(totalRows[0]?.quantidade) || 0,
            pendente: parseInt(pendenteRows[0]?.quantidade) || 0,
            '0': parseInt(status0Rows[0]?.quantidade) || 0,
            '1': parseInt(status1Rows[0]?.quantidade) || 0,
            '2': parseInt(status2Rows[0]?.quantidade) || 0,
            '3': parseInt(status3Rows[0]?.quantidade) || 0,
            '4': parseInt(status4Rows[0]?.quantidade) || 0
        };
        
        // Log para debug
        console.log('[DEBUG] Contagem status_compra:', {
            periodo: `${inicio} a ${fim}`,
            filtros: baseWhere,
            contagens
        });
        
        res.json(contagens);
    } catch (error) {
        console.error('Erro ao buscar contagem de status:', error);
        res.status(500).json({ error: 'Erro ao buscar contagem de status.' });
    }
});

app.get('/consulta', async (req, res) => {
    const { data_inicial, data_final, fornecedor, numero, chave, status, usuario, estabelecimento, tipo_nf, status_compra, observacao } = req.query;
    const inicio = normalizarData(data_inicial);
    const fim = normalizarData(data_final);

    if (!inicio || !fim) {
        return res.status(400).json({ error: 'Informe datas válidas (formato dd/mm/aaaa ou aaaa-mm-dd).' });
    }
    const filtros = [
        `DATE(${DATA_EMISSAO_EXPR}) BETWEEN ? AND ?`,
        'n.SITNFE = 1',
        ...FILTROS_XML_PRESENTE
    ];
    const valores = [inicio, fim];

    // Filtro por tipo de NF (0 = Entrada, 1 = Saída)
    if (tipo_nf !== undefined && tipo_nf !== '' && tipo_nf !== null) {
        // Extrair tpNF do XML usando SUBSTRING_INDEX
        filtros.push("SUBSTRING_INDEX(SUBSTRING_INDEX(n.XML, '<tpNF>', -1), '</tpNF>', 1) = ?");
        valores.push(tipo_nf);
    }

    if (status === 'lancada') {
        filtros.push('c.CHAVE_NFE IS NOT NULL');
    } else if (status === 'pendente') {
        filtros.push('c.CHAVE_NFE IS NULL');
    }

    // Campo unificado "Fornecedor" busca em CNPJ/CPF e Razão Social
    if (fornecedor) {
        filtros.push('(n.CNPJ_CPF LIKE ? OR n.RAZAO LIKE ?)');
        valores.push(`%${fornecedor}%`, `%${fornecedor}%`);
    }
    if (numero) {
        filtros.push("SUBSTRING(n.CHAVE, 26, 9) LIKE ?");
        valores.push(`%${numero}%`);
    }
    if (chave) {
        filtros.push('n.CHAVE LIKE ?');
        valores.push(`%${chave}%`);
    }
    if (usuario) {
        filtros.push('(CONCAT(c.USUARIO, calculo_digito(c.USUARIO)) LIKE ? OR f.NOME LIKE ?)');
        valores.push(`%${usuario}%`, `%${usuario}%`);
    }

    // Filtro por estabelecimento (usando sempre o CNPJ da tabela ESTAB associado à NF)
    const estabelecimentoNorm = cnpjEfetivo(req, estabelecimento);
    if (estabelecimentoNorm) {
        filtros.push(`${ESTAB_NF_DIGITS_SQL} = ?`);
        valores.push(estabelecimentoNorm);
    }

    // Filtro por status da compra
    if (status_compra !== undefined && status_compra !== '' && status_compra !== null) {
        if (status_compra === 'pendente') {
            // Pendente = não lançada (não existe na tabela compra)
            filtros.push('c.CHAVE_NFE IS NULL');
        } else {
            // Status numérico (0, 1, 2, 4)
            filtros.push('c.STATUS = ?');
            valores.push(status_compra);
        }
    }

    try {
        const observacaoFiltro = String(observacao || '').trim();
        if (nfeObsAtivo() && observacaoFiltro && observacaoFiltro !== '__vazia__') {
            if (!nfeObsOpcoes().includes(observacaoFiltro)) {
                return res.json({ data: [], meta: { total: 0 } });
            }
            const chavesObs = await chavesPorObservacao(observacaoFiltro);
            if (!chavesObs.length) {
                return res.json({ data: [], meta: { total: 0 } });
            }
            filtros.push(`n.CHAVE IN (${chavesObs.map(() => '?').join(',')})`);
            valores.push(...chavesObs);
        }

        const sql = `
        SELECT 
            DATE_FORMAT(${DATA_EMISSAO_EXPR}, '%Y-%m-%d') AS EMISSAO_NORMALIZADA,
            n.EMISSAO AS EMISSAO_ORIGINAL, 
            n.CNPJ_CPF, 
            n.RAZAO, 
            n.CHAVE, 
            n.VALOR, 
            SUBSTRING(n.CHAVE, 26, 9) AS NUMERO_NF,
            CASE WHEN c.CHAVE_NFE IS NOT NULL THEN 1 ELSE 0 END AS LANCADA,
            c.NUMERO AS COMPRA_NUMERO,
            c.STATUS AS COMPRA_STATUS,
            CONCAT(c.USUARIO, calculo_digito(c.USUARIO)) AS USUARIO_CODIGO,
            f.NOME AS USUARIO_NOME,
            e.FANTASIA AS ESTAB_FANTASIA
        FROM nfe_xml n
        LEFT JOIN compra c ON c.CHAVE_NFE = n.CHAVE
        LEFT JOIN funciona f ON f.MATRICULA = c.USUARIO
        LEFT JOIN ESTAB e ON ${ESTAB_JOIN_E_ON}
        WHERE ${filtros.join(' AND ')}
        ORDER BY ${DATA_EMISSAO_EXPR} DESC, n.IDNFE_XML DESC
    `;

        const [rows] = await pool.query(sql, valores);
        await anexarObservacoesNfe(rows);
        await anexarUltimasSefaz(rows);
        await anexarDanfeExportado(rows);
        let data = (nfeObsAtivo() && observacaoFiltro === '__vazia__')
            ? rows.filter((r) => !r.OBSERVACAO)
            : rows;
        const filtroDanfe = String(req.query.danfe_exportado || '').trim().toLowerCase();
        if (filtroDanfe === 'nao' || filtroDanfe === 'pendente') {
            data = data.filter((r) => !r.DANFE_EXPORTADO);
        } else if (filtroDanfe === 'sim' || filtroDanfe === 'exportado') {
            data = data.filter((r) => r.DANFE_EXPORTADO);
        }
        res.json({
            data,
            meta: {
                total: data.length
            }
        });
    } catch (error) {
        console.error('Erro ao consultar notas:', error);
        if (error.code === 'ECONNREFUSED') {
            return res.status(503).json({ 
                error: 'Serviço temporariamente indisponível. Verifique a conexão com o banco de dados.' 
            });
        }
        res.status(500).json({ error: 'Falha ao consultar notas fiscais.' });
    }
});

app.get('/api/nfe/obs-config', (_req, res) => {
    res.json({
        ativo: nfeObsAtivo(),
        opcoes: nfeObsAtivo() ? nfeObsOpcoes() : [],
    });
});

app.post('/api/nfe/obs', async (req, res) => {
    if (!nfeObsAtivo()) {
        return res.status(400).json({ error: 'Classificação de NF-e desativada.' });
    }
    const chave = String(req.body?.chave || '').replace(/\D/g, '');
    const observacao = String(req.body?.observacao || '').trim();
    if (chave.length !== 44) {
        return res.status(400).json({ error: 'Chave da NF-e inválida.' });
    }
    const opcoes = nfeObsOpcoes();
    if (observacao && !opcoes.includes(observacao)) {
        return res.status(400).json({ error: 'Observação não está na lista configurada.' });
    }
    if (observacao && obsEhLancada(observacao)) {
        try {
            if (!(await nfeEstaLancadaNoSistema(chave))) {
                return res.status(400).json({
                    error: 'Não é possível marcar "Lançada" enquanto o Status da NF estiver pendente.'
                });
            }
        } catch (error) {
            console.error('[NFE obs status NF]', error?.message || error);
            return res.status(500).json({ error: 'Falha ao validar o Status da NF.' });
        }
    }
    if (!(await garantirTabelaNfeObs())) {
        return res.status(500).json({ error: 'Tabela de observações indisponível.' });
    }
    try {
        if (!observacao) {
            await getConfNfPool().query(
                `DELETE FROM ${tabelaConfnf('conf_nfe_obs')} WHERE chave_nfe = ?`,
                [chave]
            );
        } else {
            await getConfNfPool().query(
                `INSERT INTO ${tabelaConfnf('conf_nfe_obs')} (chave_nfe, observacao, atualizado_em)
                 VALUES (?, ?, NOW())
                 ON DUPLICATE KEY UPDATE observacao = VALUES(observacao), atualizado_em = NOW()`,
                [chave, observacao]
            );
        }
        res.json({ ok: true, chave, observacao });
    } catch (error) {
        console.error('[NFE obs gravar]', error?.message || error);
        res.status(500).json({ error: 'Falha ao gravar observação.' });
    }
});

app.get('/', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/usuarios', async (req, res) => {
    try {
        const sql = `
            SELECT DISTINCT
                CONCAT(c.USUARIO, calculo_digito(c.USUARIO)) AS codigo,
                f.NOME AS nome
            FROM compra c
            LEFT JOIN funciona f ON f.MATRICULA = c.USUARIO
            WHERE c.USUARIO IS NOT NULL AND c.USUARIO <> ''
            ORDER BY nome ASC, codigo ASC
        `;
        const [rows] = await pool.query(sql);
        res.json(rows);
    } catch (error) {
        console.error('Erro ao listar usuarios:', error);
        if (error.code === 'ECONNREFUSED') {
            return res.status(503).json({ 
                error: 'Serviço temporariamente indisponível. Verifique a conexão com o banco de dados.' 
            });
        }
        res.status(500).json({ error: 'Falha ao listar usuarios.' });
    }
});

// ============================================
// ENDPOINTS DE GERENCIAMENTO DE SERVIDORES
// ============================================

function servidorDaSessao(req) {
    const sid = (req.usuario && req.usuario.serverId) || currentServer;
    return sid && serverConfigs[sid] ? sid : currentServer;
}

// Listar servidores disponíveis
app.get('/servidores', async (req, res) => {
    try {
        const atual = servidorDaSessao(req);
        const servidores = Object.keys(serverConfigs).map(id => ({
            id,
            name: serverConfigs[id].name,
            host: serverConfigs[id].host,
            database: serverConfigs[id].database,
            atual: id === atual
        }));
        
        res.json({
            servidores,
            atual
        });
    } catch (error) {
        console.error('Erro ao listar servidores:', error);
        res.status(500).json({ error: 'Erro ao listar servidores' });
    }
});

// Obter servidor atual
app.get('/servidor-atual', async (req, res) => {
    try {
        const atual = servidorDaSessao(req);
        const config = serverConfigs[atual];
        res.json({
            id: atual,
            name: config.name,
            host: config.host,
            database: config.database
        });
    } catch (error) {
        console.error('Erro ao obter servidor atual:', error);
        res.status(500).json({ error: 'Erro ao obter servidor atual' });
    }
});

// Trocar de servidor
app.post('/trocar-servidor', async (req, res) => {
    try {
        const { serverId } = req.body;
        
        if (!serverId) {
            return res.status(400).json({ error: 'ID do servidor não informado' });
        }
        
        if (!serverConfigs[serverId]) {
            return res.status(404).json({ error: `Servidor "${serverId}" não encontrado` });
        }
        
        // Testar conexão com o novo servidor
        const conexaoOk = await testarConexao(serverId);
        
        if (!conexaoOk) {
            return res.status(500).json({ 
                error: `Não foi possível conectar ao servidor "${serverConfigs[serverId].name}"`,
                details: 'Verifique se o servidor está acessível e as credenciais estão corretas'
            });
        }
        
        currentServer = serverId;
        atualizarServidorSessao(req, res, serverId);
        
        const config = serverConfigs[serverId];
        console.log(`[INFO] Servidor alterado para: ${config.name} (${serverId})`);
        
        res.json({
            success: true,
            message: `Conectado ao servidor "${config.name}"`,
            servidor: {
                id: serverId,
                name: config.name,
                host: config.host,
                database: config.database
            }
        });
    } catch (error) {
        console.error('Erro ao trocar servidor:', error);
        res.status(500).json({ error: 'Erro ao trocar servidor', details: error.message });
    }
});

// Testar conexão com um servidor específico
app.post('/testar-servidor', async (req, res) => {
    try {
        const { serverId } = req.body;
        
        if (!serverId) {
            return res.status(400).json({ error: 'ID do servidor não informado' });
        }
        
        if (!serverConfigs[serverId]) {
            return res.status(404).json({ error: `Servidor "${serverId}" não encontrado` });
        }
        
        const conexaoOk = await testarConexao(serverId);
        const config = serverConfigs[serverId];
        
        res.json({
            success: conexaoOk,
            servidor: {
                id: serverId,
                name: config.name,
                host: config.host,
                database: config.database
            },
            message: conexaoOk 
                ? `Conexão com "${config.name}" estabelecida com sucesso`
                : `Falha ao conectar com "${config.name}"`
        });
    } catch (error) {
        console.error('Erro ao testar servidor:', error);
        res.status(500).json({ error: 'Erro ao testar servidor', details: error.message });
    }
});

app.get('/estabelecimentos', async (req, res) => {
    try {
        // Primeiro tentar buscar da tabela ESTAB
        let sql = `
            SELECT DISTINCT
                e.CNPJ AS cnpj,
                COALESCE(e.FANTASIA, e.RAZAO, e.CNPJ) AS nome
            FROM ESTAB e
            WHERE e.CNPJ IS NOT NULL AND e.CNPJ <> ''
            ORDER BY nome ASC
        `;
        
        let [rows] = await pool.query(sql);
        
        // Se não retornar resultados, tentar buscar estabelecimentos das compras
        if (!rows || rows.length === 0) {
            sql = `
                SELECT DISTINCT
                    c.ESTAB AS cnpj,
                    COALESCE(e.FANTASIA, e.RAZAO, c.ESTAB) AS nome
                FROM compra c
                LEFT JOIN ESTAB e ON e.CNPJ = c.ESTAB
                WHERE c.ESTAB IS NOT NULL AND c.ESTAB <> ''
                ORDER BY nome ASC
            `;
            [rows] = await pool.query(sql);
        }

        const escopo = cnpjDaSessao(req);
        if (!escopo.todasLojas && escopo.cnpj) {
            rows = (rows || []).filter((r) => String(r.cnpj || '').replace(/\D/g, '') === escopo.cnpj);
        }
        
        res.json(rows || []);
    } catch (error) {
        console.error('Erro ao listar estabelecimentos:', error);
        console.error('Detalhes do erro:', error.message);
        if (error.code === 'ECONNREFUSED') {
            return res.status(503).json({ 
                error: 'Serviço temporariamente indisponível. Verifique a conexão com o banco de dados.' 
            });
        }
        if (error.code === 'ER_NO_SUCH_TABLE') {
            console.error('Tabela ESTAB não encontrada. Tentando buscar da tabela compra...');
            // Se a tabela ESTAB não existe, buscar apenas das compras
            try {
                const sqlCompra = `
                    SELECT DISTINCT
                        c.ESTAB AS cnpj,
                        c.ESTAB AS nome
                    FROM compra c
                    WHERE c.ESTAB IS NOT NULL AND c.ESTAB <> ''
                    ORDER BY c.ESTAB ASC
                `;
                const [rowsCompra] = await pool.query(sqlCompra);
                const escopo = cnpjDaSessao(req);
                let rows = rowsCompra || [];
                if (!escopo.todasLojas && escopo.cnpj) {
                    rows = rows.filter((r) => String(r.cnpj || '').replace(/\D/g, '') === escopo.cnpj);
                }
                return res.json(rows);
            } catch (errorCompra) {
                console.error('Erro ao buscar estabelecimentos da compra:', errorCompra);
            }
        }
        res.status(500).json({ error: 'Falha ao listar estabelecimentos.' });
    }
});

app.get('/danfe/:chave', async (req, res) => {
    const { chave } = req.params;
    if (!/^\d{44}$/.test(chave)) {
        return res.status(400).json({ error: 'Informe uma chave com 44 dígitos.' });
    }
    if (!DANFE_API_KEY) {
        return res.status(500).json({ error: 'API key do DANFE não configurada.' });
    }

    try {
        const pdf = await obterPdfDanfePorChave(chave);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${pdf.filename}"`);
        return res.send(pdf.buffer);
    } catch (error) {
        console.error('Erro ao baixar DANFE:', error?.message || error);
        return res.status(502).json({
            error: error?.message || 'Falha ao gerar DANFE. Tente novamente.'
        });
    }
});

/**
 * Gera DANFE (PDF) de várias chaves e devolve um ZIP.
 * body: { chaves: string[] }
 */
app.post('/danfe/lote', async (req, res) => {
    if (!DANFE_API_KEY) {
        return res.status(500).json({ error: 'API key do DANFE não configurada.' });
    }
    const brutas = Array.isArray(req.body?.chaves) ? req.body.chaves : [];
    const chaves = [...new Set(
        brutas.map((c) => String(c || '').replace(/\D/g, '')).filter((c) => /^\d{44}$/.test(c))
    )];
    if (!chaves.length) {
        return res.status(400).json({ error: 'Informe ao menos uma chave de 44 dígitos.' });
    }
    if (chaves.length > DANFE_LOTE_MAX) {
        return res.status(400).json({
            error: `No máximo ${DANFE_LOTE_MAX} DANFEs por vez. Refine o filtro ou baixe em partes.`,
            max: DANFE_LOTE_MAX,
            solicitado: chaves.length
        });
    }

    const erros = [];
    const okChaves = [];
    const zip = new AdmZip();
    try {
        await mapearComLimite(chaves, DANFE_LOTE_CONCORRENCIA, async (chave) => {
            try {
                const pdf = await obterPdfDanfePorChave(chave);
                const nome = String(pdf.filename || `danfe-${chave}.pdf`).replace(/[\\/]/g, '_');
                zip.addFile(nome, pdf.buffer);
                okChaves.push(chave);
            } catch (error) {
                const msg = error?.message || 'Falha ao gerar DANFE';
                erros.push(`${chave}: ${msg}`);
                console.error(`[DANFE lote] ${chave}:`, msg);
            }
        });
    } catch (error) {
        console.error('[DANFE lote]', error);
        return res.status(500).json({ error: 'Falha ao gerar o lote de DANFEs.' });
    }

    if (!okChaves.length) {
        return res.status(502).json({
            error: 'Não foi possível gerar nenhum DANFE.',
            erros
        });
    }
    try {
        await marcarDanfesExportados(okChaves);
    } catch (error) {
        console.error('[DANFE export marcar]', error?.message || error);
    }
    if (erros.length) {
        zip.addFile('_erros.txt', Buffer.from(erros.join('\n'), 'utf8'));
    }

    const dataArq = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="danfes-${dataArq}.zip"`);
    res.setHeader('X-Danfe-Ok', String(okChaves.length));
    res.setHeader('X-Danfe-Erros', String(erros.length));
    return res.send(zip.toBuffer());
});

const XML_LOTE_MAX = Math.min(Math.max(Number(process.env.XML_LOTE_MAX || 10000), 1), 50000);

/** ZIP com XMLs do filtro (lê nfe_xml.XML no SAC). */
app.post('/xml/lote', async (req, res) => {
    const brutas = Array.isArray(req.body?.chaves) ? req.body.chaves : [];
    const chaves = [...new Set(
        brutas.map((c) => String(c || '').replace(/\D/g, '')).filter((c) => /^\d{44}$/.test(c))
    )];
    if (!chaves.length) {
        return res.status(400).json({ error: 'Informe ao menos uma chave de 44 dígitos.' });
    }
    if (chaves.length > XML_LOTE_MAX) {
        return res.status(400).json({
            error: `No máximo ${XML_LOTE_MAX} XMLs por vez. Refine o filtro ou baixe em partes.`,
            max: XML_LOTE_MAX,
            solicitado: chaves.length
        });
    }

    try {
        const placeholders = chaves.map(() => '?').join(',');
        const [rows] = await pool.query(
            `SELECT CHAVE, XML FROM nfe_xml WHERE CHAVE IN (${placeholders})`,
            chaves
        );
        const porChave = new Map();
        for (const row of rows || []) {
            const ch = String(row.CHAVE || '').replace(/\D/g, '');
            if (ch.length === 44 && row.XML != null && row.XML !== '') {
                porChave.set(ch, row.XML);
            }
        }

        const erros = [];
        const zip = new AdmZip();
        let ok = 0;
        for (const chave of chaves) {
            const xml = porChave.get(chave);
            if (xml == null) {
                erros.push(`${chave}: XML não encontrado no banco`);
                continue;
            }
            const buf = Buffer.isBuffer(xml) ? xml : Buffer.from(String(xml), 'utf8');
            zip.addFile(`nfe-${chave}.xml`, buf);
            ok += 1;
        }
        if (!ok) {
            return res.status(404).json({ error: 'Nenhum XML encontrado no banco para as chaves informadas.', erros });
        }
        if (erros.length) {
            zip.addFile('_erros.txt', Buffer.from(erros.join('\n'), 'utf8'));
        }
        const dataArq = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="xmls-nfe-${dataArq}.zip"`);
        res.setHeader('X-Xml-Ok', String(ok));
        res.setHeader('X-Xml-Erros', String(erros.length));
        return res.send(zip.toBuffer());
    } catch (error) {
        console.error('[XML lote]', error);
        return res.status(500).json({ error: 'Falha ao gerar o lote de XMLs.' });
    }
});

// ─────────────────────────────────────────────────────────────
// Persistência da consulta de situação/eventos na SEFAZ (banco confnf)
// ─────────────────────────────────────────────────────────────
const tabelaConfnf = (name) => `\`${CONFN_DB_NAME}\`.\`${name}\``;

const NFE_OBS_PADRAO = [
    'BONIFICAÇÃO S/ PEDIDO (EMAIL ENVIADO)',
    'CANCELADA',
    'CONSUMO INTERNO',
    'DEVOLUÇÃO DE VENDA',
    'DEVOLUÇÃO INTERNA',
    'DEVOLUÇÃO TOTAL',
    'DIVERGÊNCIA NO PEDIDO (VALOR MAIOR)',
    'DIVERGÊNCIA NO PEDIDO (CONDIÇÃO DE PAGAMENTO)',
    'DIVERGÊNCIA NO PEDIDO (QUANTIDADE)',
    'LANÇADA',
    'NF INCORRETA',
    'SEM PEDIDO (EMAIL ENVIADO)',
    'SERÁ CANCELADA',
    'TRANSF.INSUMO P/ PRODUCAO ROTISSERIA',
    'TROCA PRODUTO IMPROPRIO',
];

function nfeObsAtivo() {
    const v = String(process.env.NFE_OBS_ATIVO || '').trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'sim' || v === 'yes';
}

function nfeObsOpcoes() {
    const raw = String(process.env.NFE_OBS_LISTA || '');
    const lista = raw.split(/[|;]/).map((s) => s.trim()).filter(Boolean);
    return lista.length ? lista : NFE_OBS_PADRAO;
}

function obsEhLancada(texto) {
    return String(texto || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim() === 'lancada';
}

async function nfeEstaLancadaNoSistema(chave) {
    const [rows] = await pool.query(
        'SELECT 1 AS ok FROM compra WHERE CHAVE_NFE = ? LIMIT 1',
        [chave]
    );
    return Array.isArray(rows) && rows.length > 0;
}

let tabelaNfeObsOk = false;
async function garantirTabelaNfeObs() {
    if (tabelaNfeObsOk) return true;
    try {
        await getConfNfPool().query(`SELECT 1 FROM ${tabelaConfnf('conf_nfe_obs')} LIMIT 1`);
        tabelaNfeObsOk = true;
        return true;
    } catch (_e) {
        try {
            await getConfNfPool().query(`
                CREATE TABLE IF NOT EXISTS ${tabelaConfnf('conf_nfe_obs')} (
                    chave_nfe VARCHAR(44) NOT NULL,
                    observacao VARCHAR(160) NOT NULL DEFAULT '',
                    atualizado_em DATETIME NOT NULL,
                    PRIMARY KEY (chave_nfe),
                    KEY idx_conf_nfe_obs_observacao (observacao)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `);
            tabelaNfeObsOk = true;
            return true;
        } catch (error) {
            console.error('[NFE obs tabela]', error?.message || error);
            return false;
        }
    }
}

async function anexarObservacoesNfe(rows) {
    if (!nfeObsAtivo() || !Array.isArray(rows) || !rows.length) return rows;
    if (!(await garantirTabelaNfeObs())) return rows;
    const chaves = [...new Set(rows.map((r) => r.CHAVE || r.chave).filter(Boolean))];
    if (!chaves.length) return rows;
    try {
        const [obs] = await getConfNfPool().query(
            `SELECT chave_nfe, observacao FROM ${tabelaConfnf('conf_nfe_obs')} WHERE chave_nfe IN (${chaves.map(() => '?').join(',')})`,
            chaves
        );
        const mapa = {};
        for (const o of obs || []) {
            const k = o.chave_nfe || o.CHAVE_NFE;
            if (k) mapa[k] = o.observacao || o.OBSERVACAO || '';
        }
        for (const row of rows) {
            row.OBSERVACAO = mapa[row.CHAVE] || '';
        }
    } catch (error) {
        console.warn('[NFE obs listar]', error?.message || error);
    }
    return rows;
}

let tabelaDanfeExportOk = false;
async function garantirTabelaDanfeExport() {
    if (tabelaDanfeExportOk) return true;
    try {
        await getConfNfPool().query(`SELECT 1 FROM ${tabelaConfnf('conf_nfe_danfe_export')} LIMIT 1`);
        tabelaDanfeExportOk = true;
        return true;
    } catch (_e) {
        try {
            await getConfNfPool().query(`
                CREATE TABLE IF NOT EXISTS ${tabelaConfnf('conf_nfe_danfe_export')} (
                    chave_nfe VARCHAR(44) NOT NULL,
                    exportado_em DATETIME NOT NULL,
                    origem VARCHAR(20) NOT NULL DEFAULT 'lote',
                    PRIMARY KEY (chave_nfe),
                    KEY idx_danfe_export_em (exportado_em)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `);
            tabelaDanfeExportOk = true;
            return true;
        } catch (error) {
            console.error('[DANFE export tabela]', error?.message || error);
            return false;
        }
    }
}

async function anexarDanfeExportado(rows) {
    if (!Array.isArray(rows) || !rows.length) return rows;
    for (const row of rows) {
        row.DANFE_EXPORTADO = false;
        row.DANFE_EXPORTADO_EM = null;
    }
    if (!(await garantirTabelaDanfeExport())) return rows;
    const chaves = [...new Set(rows.map((r) => String(r.CHAVE || r.chave || '').replace(/\D/g, '')).filter((c) => c.length === 44))];
    if (!chaves.length) return rows;
    try {
        const [marcadas] = await getConfNfPool().query(
            `SELECT chave_nfe, DATE_FORMAT(exportado_em, '%Y-%m-%dT%H:%i:%s') AS exportado_em
             FROM ${tabelaConfnf('conf_nfe_danfe_export')}
             WHERE chave_nfe IN (${chaves.map(() => '?').join(',')})`,
            chaves
        );
        const mapa = {};
        for (const m of marcadas || []) {
            const k = String(m.chave_nfe || m.CHAVE_NFE || '').replace(/\D/g, '');
            if (k) mapa[k] = m.exportado_em || m.EXPORTADO_EM || true;
        }
        for (const row of rows) {
            const k = String(row.CHAVE || '').replace(/\D/g, '');
            if (!mapa[k]) continue;
            row.DANFE_EXPORTADO = true;
            row.DANFE_EXPORTADO_EM = mapa[k] === true ? null : mapa[k];
        }
    } catch (error) {
        console.warn('[DANFE export listar]', error?.message || error);
    }
    return rows;
}

async function marcarDanfesExportados(chaves) {
    const unicas = [...new Set((chaves || []).map((c) => String(c || '').replace(/\D/g, '')).filter((c) => c.length === 44))];
    if (!unicas.length) return 0;
    if (!(await garantirTabelaDanfeExport())) {
        console.warn('[DANFE export] tabela indisponível — NFs não foram marcadas.');
        return 0;
    }
    const sql = `
        INSERT INTO ${tabelaConfnf('conf_nfe_danfe_export')} (chave_nfe, exportado_em, origem)
        VALUES (?, NOW(), 'lote')
        ON DUPLICATE KEY UPDATE exportado_em = VALUES(exportado_em), origem = VALUES(origem)`;
    let n = 0;
    for (const chave of unicas) {
        await getConfNfPool().query(sql, [chave]);
        n++;
    }
    return n;
}

async function anexarUltimasSefaz(rows) {
    if (!Array.isArray(rows) || !rows.length) return rows;
    const chaves = [...new Set(rows.map((r) => String(r.CHAVE || '').replace(/\D/g, '')).filter((c) => c.length === 44))];
    if (!chaves.length) return rows;
    const mapa = {};
    try {
        if (await garantirTabelasSefazConsulta()) {
            const [ult] = await getConfNfPool().query(
                `SELECT c.chave_nfe, c.situacao, c.situacao_label, c.c_stat, c.tem_cce,
                        DATE_FORMAT(c.consultado_em, '%Y-%m-%dT%H:%i:%s') AS consultado_em
                 FROM ${tabelaConfnf('conf_sefaz_consulta')} c
                 INNER JOIN (
                     SELECT chave_nfe, MAX(id) AS id
                     FROM ${tabelaConfnf('conf_sefaz_consulta')}
                     WHERE chave_nfe IN (${chaves.map(() => '?').join(',')})
                     GROUP BY chave_nfe
                 ) u ON u.id = c.id`,
                chaves
            );
            for (const r of ult || []) {
                const k = colRow(r, 'chave_nfe');
                if (!k) continue;
                mapa[k] = {
                    situacao: colRow(r, 'situacao') || null,
                    situacaoLabel: colRow(r, 'situacao_label') || null,
                    cStat: colRow(r, 'c_stat') || null,
                    temCce: Number(colRow(r, 'tem_cce')) === 1,
                    consultadoEm: dataConsultaSefaz(colRow(r, 'consultado_em')),
                };
            }
        }
    } catch (error) {
        console.warn('[SEFAZ listar ultima]', error?.message || error);
    }
    for (const chave of chaves) {
        if (mapa[chave]) continue;
        const cache = historicoDoCache(chave)[0];
        if (!cache) continue;
        mapa[chave] = {
            situacao: cache.situacao || null,
            situacaoLabel: cache.situacaoLabel || null,
            cStat: cache.cStat || null,
            temCce: Boolean(cache.temCce),
            consultadoEm: cache.consultadoEm || null,
        };
    }
    for (const row of rows) {
        const k = String(row.CHAVE || '').replace(/\D/g, '');
        row.SEFAZ = mapa[k] || null;
    }
    return rows;
}

async function chavesPorObservacao(observacao) {
    if (!observacao || !(await garantirTabelaNfeObs())) return [];
    try {
        const [rows] = await getConfNfPool().query(
            `SELECT chave_nfe FROM ${tabelaConfnf('conf_nfe_obs')} WHERE observacao = ?`,
            [observacao]
        );
        return (rows || []).map((r) => r.chave_nfe || r.CHAVE_NFE).filter(Boolean);
    } catch (error) {
        console.warn('[NFE obs filtro]', error?.message || error);
        return [];
    }
}

// ─────────────────────────────────────────────────────────────
// Persistência da consulta de situação/eventos na SEFAZ (banco confnf)
// ─────────────────────────────────────────────────────────────
const SEFAZ_CACHE_PATH = path.join(__dirname, '.sefaz-consulta-cache.json');
let tabelasSefazConsultaOk = false;

function lerCacheSefazDisco() {
    try {
        return JSON.parse(fs.readFileSync(SEFAZ_CACHE_PATH, 'utf8'));
    } catch (_e) {
        return {};
    }
}

function lerCacheSefaz(chave) {
    const all = lerCacheSefazDisco();
    return all[chave] || null;
}

function historicoDoCache(chave) {
    const cache = lerCacheSefaz(chave);
    if (!cache) return [];
    if (Array.isArray(cache.historico) && cache.historico.length) return cache.historico;
    return [cache];
}

function gravarCacheSefaz(chave, painel, historico) {
    if (!chave || !painel) return;
    try {
        const all = lerCacheSefazDisco();
        const lista = Array.isArray(historico) && historico.length ? historico : [painel];
        all[chave] = { ...lista[0], historico: lista };
        fs.writeFileSync(SEFAZ_CACHE_PATH, JSON.stringify(all));
    } catch (error) {
        console.warn('[SEFAZ cache arquivo]', error?.message || error);
    }
}

const PREFIXO_DETALHE_EVT = 'SEFAZ_EVT:';

function empacotarDetalheSefaz(detalhe, eventos) {
    return PREFIXO_DETALHE_EVT + JSON.stringify({ detalhe: detalhe || null, eventos: eventos || [] });
}

function desempacotarDetalheSefaz(raw) {
    const s = String(raw || '');
    if (!s.startsWith(PREFIXO_DETALHE_EVT)) return { detalhe: raw || null, eventos: null };
    try {
        const o = JSON.parse(s.slice(PREFIXO_DETALHE_EVT.length));
        return { detalhe: o.detalhe || null, eventos: Array.isArray(o.eventos) ? o.eventos : [] };
    } catch (_e) {
        return { detalhe: raw, eventos: null };
    }
}

async function criarTabelaEventoSefaz() {
    try {
        await getConfNfPool().query(`
            CREATE TABLE IF NOT EXISTS ${tabelaConfnf('conf_sefaz_evento')} (
                id INT NOT NULL AUTO_INCREMENT,
                id_consulta INT NOT NULL,
                chave_nfe VARCHAR(44) NOT NULL,
                tp_evento VARCHAR(10) DEFAULT NULL,
                n_seq INT DEFAULT NULL,
                descricao VARCHAR(255) DEFAULT NULL,
                protocolo VARCHAR(30) DEFAULT NULL,
                dh_evento VARCHAR(40) DEFAULT NULL,
                dh_reg_evento VARCHAR(40) DEFAULT NULL,
                orgao VARCHAR(80) DEFAULT NULL,
                x_correcao TEXT,
                PRIMARY KEY (id),
                KEY idx_conf_sefaz_evento_consulta (id_consulta),
                KEY idx_conf_sefaz_evento_chave (chave_nfe)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        return true;
    } catch (error) {
        console.error('[SEFAZ tabela evento]', error?.message || error);
        return false;
    }
}

async function garantirColunasSefazConsultaProtocolo() {
    try {
        const [cols] = await getConfNfPool().query(
            `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'conf_sefaz_consulta'`,
            [CONFN_DB_NAME]
        );
        const nomes = new Set((cols || []).map((c) => String(c.COLUMN_NAME || c.column_name).toLowerCase()));
        const t = tabelaConfnf('conf_sefaz_consulta');
        if (!nomes.has('n_prot')) {
            await getConfNfPool().query(`ALTER TABLE ${t} ADD COLUMN n_prot VARCHAR(30) DEFAULT NULL AFTER c_stat`);
        }
        if (!nomes.has('dh_recbto')) {
            await getConfNfPool().query(`ALTER TABLE ${t} ADD COLUMN dh_recbto VARCHAR(40) DEFAULT NULL AFTER n_prot`);
        }
    } catch (err) {
        console.warn('[SEFAZ colunas protocolo]', err?.message || err);
    }
}

async function garantirTabelasSefazConsulta() {
    if (tabelasSefazConsultaOk) return true;
    try {
        await getConfNfPool().query(`SELECT 1 FROM ${tabelaConfnf('conf_sefaz_consulta')} LIMIT 1`);
        await garantirColunasSefazConsultaProtocolo();
        try {
            await getConfNfPool().query(`SELECT 1 FROM ${tabelaConfnf('conf_sefaz_evento')} LIMIT 1`);
        } catch (_errEvt) {
            await criarTabelaEventoSefaz();
        }
        tabelasSefazConsultaOk = true;
        return true;
    } catch (_errSelect) {
        try {
            await getConfNfPool().query(`
            CREATE TABLE IF NOT EXISTS ${tabelaConfnf('conf_sefaz_consulta')} (
                id INT NOT NULL AUTO_INCREMENT,
                chave_nfe VARCHAR(44) NOT NULL,
                estab VARCHAR(20) DEFAULT NULL,
                consultado_em DATETIME NOT NULL,
                situacao VARCHAR(20) DEFAULT NULL,
                situacao_label VARCHAR(80) DEFAULT NULL,
                c_stat VARCHAR(10) DEFAULT NULL,
                x_motivo VARCHAR(255) DEFAULT NULL,
                ambiente VARCHAR(20) DEFAULT NULL,
                tem_cce TINYINT(1) NOT NULL DEFAULT 0,
                detalhe TEXT,
                PRIMARY KEY (id),
                KEY idx_conf_sefaz_consulta_chave (chave_nfe)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
            await getConfNfPool().query(`
            CREATE TABLE IF NOT EXISTS ${tabelaConfnf('conf_sefaz_evento')} (
                id INT NOT NULL AUTO_INCREMENT,
                id_consulta INT NOT NULL,
                chave_nfe VARCHAR(44) NOT NULL,
                tp_evento VARCHAR(10) DEFAULT NULL,
                n_seq INT DEFAULT NULL,
                descricao VARCHAR(255) DEFAULT NULL,
                protocolo VARCHAR(30) DEFAULT NULL,
                dh_evento VARCHAR(40) DEFAULT NULL,
                dh_reg_evento VARCHAR(40) DEFAULT NULL,
                orgao VARCHAR(80) DEFAULT NULL,
                x_correcao TEXT,
                PRIMARY KEY (id),
                KEY idx_conf_sefaz_evento_consulta (id_consulta),
                KEY idx_conf_sefaz_evento_chave (chave_nfe),
                CONSTRAINT fk_conf_sefaz_evento_consulta
                    FOREIGN KEY (id_consulta) REFERENCES ${tabelaConfnf('conf_sefaz_consulta')} (id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
            await garantirColunasSefazConsultaProtocolo();
            tabelasSefazConsultaOk = true;
            return true;
        } catch (errCreate) {
            try {
                await getConfNfPool().query(`CREATE DATABASE IF NOT EXISTS \`${CONFN_DB_NAME}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
                await getConfNfPool().query(`
            CREATE TABLE IF NOT EXISTS ${tabelaConfnf('conf_sefaz_consulta')} (
                id INT NOT NULL AUTO_INCREMENT,
                chave_nfe VARCHAR(44) NOT NULL,
                estab VARCHAR(20) DEFAULT NULL,
                consultado_em DATETIME NOT NULL,
                situacao VARCHAR(20) DEFAULT NULL,
                situacao_label VARCHAR(80) DEFAULT NULL,
                c_stat VARCHAR(10) DEFAULT NULL,
                x_motivo VARCHAR(255) DEFAULT NULL,
                ambiente VARCHAR(20) DEFAULT NULL,
                tem_cce TINYINT(1) NOT NULL DEFAULT 0,
                detalhe TEXT,
                PRIMARY KEY (id),
                KEY idx_conf_sefaz_consulta_chave (chave_nfe)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE utf8mb4_unicode_ci
        `);
                await getConfNfPool().query(`
            CREATE TABLE IF NOT EXISTS ${tabelaConfnf('conf_sefaz_evento')} (
                id INT NOT NULL AUTO_INCREMENT,
                id_consulta INT NOT NULL,
                chave_nfe VARCHAR(44) NOT NULL,
                tp_evento VARCHAR(10) DEFAULT NULL,
                n_seq INT DEFAULT NULL,
                descricao VARCHAR(255) DEFAULT NULL,
                protocolo VARCHAR(30) DEFAULT NULL,
                dh_evento VARCHAR(40) DEFAULT NULL,
                dh_reg_evento VARCHAR(40) DEFAULT NULL,
                orgao VARCHAR(80) DEFAULT NULL,
                x_correcao TEXT,
                PRIMARY KEY (id),
                KEY idx_conf_sefaz_evento_consulta (id_consulta),
                KEY idx_conf_sefaz_evento_chave (chave_nfe)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE utf8mb4_unicode_ci
        `);
                tabelasSefazConsultaOk = true;
                return true;
            } catch (error) {
                console.error('[SEFAZ tabelas confnf]', error?.message || errCreate?.message || error);
                return false;
            }
        }
    }
}

function colRow(row, ...names) {
    if (!row) return undefined;
    const keys = Object.keys(row);
    for (const n of names) {
        const k = keys.find((x) => x.toLowerCase() === n.toLowerCase());
        if (k !== undefined) return row[k];
    }
    return undefined;
}

function dataHoraLocalIso(valor) {
    const date = valor instanceof Date ? valor : new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function dataConsultaSefaz(valor) {
    if (!valor) return null;
    if (valor instanceof Date) {
        const p = (n) => String(n).padStart(2, '0');
        return `${valor.getUTCFullYear()}-${p(valor.getUTCMonth() + 1)}-${p(valor.getUTCDate())}T${p(valor.getUTCHours())}:${p(valor.getUTCMinutes())}:${p(valor.getUTCSeconds())}`;
    }
    const s = String(valor).trim().replace(' ', 'T');
    return s.replace(/\.\d+Z$/i, '').replace(/Z$/i, '');
}

function montarPainelSefaz(row, eventosRows) {
    if (!row) return null;
    const unpacked = desempacotarDetalheSefaz(colRow(row, 'detalhe'));
    const eventosTabela = (eventosRows || []).map((ev) => ({
        tpEvento: colRow(ev, 'tp_evento'),
        nSeqEvento: colRow(ev, 'n_seq'),
        descricao: colRow(ev, 'descricao'),
        protocolo: colRow(ev, 'protocolo'),
        dhEvento: colRow(ev, 'dh_evento'),
        dhRegEvento: colRow(ev, 'dh_reg_evento'),
        orgao: colRow(ev, 'orgao'),
        xCorrecao: colRow(ev, 'x_correcao') || '',
    }));
    const eventos = eventosTabela.length ? eventosTabela : (unpacked.eventos || []);
    return {
        id: colRow(row, 'id'),
        chave: colRow(row, 'chave_nfe', 'chave'),
        estab: colRow(row, 'estab') || null,
        consultadoEm: dataConsultaSefaz(colRow(row, 'consultado_em')),
        situacao: colRow(row, 'situacao'),
        situacaoLabel: colRow(row, 'situacao_label'),
        cStat: colRow(row, 'c_stat'),
        nProt: colRow(row, 'n_prot'),
        dhRecbto: colRow(row, 'dh_recbto'),
        xMotivo: colRow(row, 'x_motivo'),
        ambiente: colRow(row, 'ambiente') || '',
        temCce: Number(colRow(row, 'tem_cce')) === 1 || eventos.some((e) => String(e.tpEvento) === '110110'),
        detalhe: unpacked.detalhe,
        eventos,
    };
}

function painelSefazMemoria(chave, estab, statusSefaz) {
    const eventos = Array.isArray(statusSefaz.eventos) ? statusSefaz.eventos : [];
    const temCce = Boolean(statusSefaz.temCce) || eventos.some((e) => String(e.tpEvento) === '110110');
    return {
        chave,
        estab: estab || null,
        consultadoEm: dataHoraLocalIso(),
        situacao: statusSefaz.situacao || null,
        situacaoLabel: statusSefaz.label || null,
        cStat: statusSefaz.cStat != null ? String(statusSefaz.cStat) : null,
        nProt: statusSefaz.nProt || null,
        dhRecbto: statusSefaz.dhRecbto || null,
        xMotivo: statusSefaz.xMotivo || null,
        ambiente: statusSefaz.ambiente || '',
        temCce,
        detalhe: statusSefaz.detalhe || null,
        eventos,
    };
}

async function buscarConsultasSefaz(chave) {
    const fallback = historicoDoCache(chave);
    try {
        if (!(await garantirTabelasSefazConsulta())) return fallback;
        const [rows] = await getConfNfPool().query(
            `SELECT id, chave_nfe, estab, DATE_FORMAT(consultado_em, '%Y-%m-%dT%H:%i:%s') AS consultado_em,
                    situacao, situacao_label, c_stat, n_prot, dh_recbto, x_motivo, ambiente, tem_cce, detalhe
             FROM ${tabelaConfnf('conf_sefaz_consulta')} WHERE chave_nfe = ? ORDER BY id DESC`,
            [chave]
        );
        if (!rows || rows.length === 0) return fallback;
        const ids = rows.map((r) => colRow(r, 'id')).filter((id) => id != null);
        let evs = [];
        if (ids.length) {
            try {
                const [evRows] = await getConfNfPool().query(
                    `SELECT * FROM ${tabelaConfnf('conf_sefaz_evento')} WHERE id_consulta IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`,
                    ids
                );
                evs = evRows || [];
            } catch (_errEvs) {
                evs = [];
            }
        }
        const porConsulta = {};
        for (const ev of evs) {
            const id = colRow(ev, 'id_consulta');
            (porConsulta[id] || (porConsulta[id] = [])).push(ev);
        }
        return rows.map((row) => montarPainelSefaz(row, porConsulta[colRow(row, 'id')] || []));
    } catch (error) {
        console.error('[SEFAZ buscar historico]', error?.message || error);
        return fallback;
    }
}

async function buscarUltimaConsultaSefaz(chave) {
    const lista = await buscarConsultasSefaz(chave);
    return lista[0] || null;
}

async function salvarConsultaSefaz(chave, estab, statusSefaz) {
    const painelMemoria = painelSefazMemoria(chave, estab, statusSefaz);
    const historicoLocal = [painelMemoria, ...historicoDoCache(chave)];
    gravarCacheSefaz(chave, painelMemoria, historicoLocal);
    try {
        if (!(await garantirTabelasSefazConsulta())) {
            return { consulta: painelMemoria, historico: historicoLocal };
        }
        const eventos = painelMemoria.eventos;
        const [ins] = await getConfNfPool().query(
            `INSERT INTO ${tabelaConfnf('conf_sefaz_consulta')}
                (chave_nfe, estab, consultado_em, situacao, situacao_label, c_stat, n_prot, dh_recbto, x_motivo, ambiente, tem_cce, detalhe)
             VALUES (?, ?, NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                chave,
                estab || null,
                painelMemoria.situacao,
                painelMemoria.situacaoLabel,
                painelMemoria.cStat,
                painelMemoria.nProt ? String(painelMemoria.nProt).slice(0, 30) : null,
                painelMemoria.dhRecbto ? String(painelMemoria.dhRecbto).slice(0, 40) : null,
                painelMemoria.xMotivo ? String(painelMemoria.xMotivo).slice(0, 255) : null,
                painelMemoria.ambiente,
                painelMemoria.temCce ? 1 : 0,
                empacotarDetalheSefaz(painelMemoria.detalhe, eventos),
            ]
        );
        const idConsulta = ins.insertId;
        try {
            for (const ev of eventos) {
                await getConfNfPool().query(
                    `INSERT INTO ${tabelaConfnf('conf_sefaz_evento')}
                    (id_consulta, chave_nfe, tp_evento, n_seq, descricao, protocolo, dh_evento, dh_reg_evento, orgao, x_correcao)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        idConsulta,
                        chave,
                        ev.tpEvento || null,
                        ev.nSeqEvento || 0,
                        ev.descricao ? String(ev.descricao).slice(0, 160) : null,
                        ev.protocolo || null,
                        ev.dhEvento || null,
                        ev.dhRegEvento || null,
                        ev.orgao || null,
                        ev.xCorrecao || null,
                    ]
                );
            }
        } catch (errEv) {
            console.warn('[SEFAZ salvar eventos]', errEv?.message || errEv);
            await criarTabelaEventoSefaz();
        }
        const historico = await buscarConsultasSefaz(chave);
        const gravado = historico[0] || painelMemoria;
        const lista = historico.length ? historico : [gravado];
        gravarCacheSefaz(chave, gravado, lista);
        return { consulta: gravado, historico: lista };
    } catch (error) {
        console.error('[SEFAZ salvar consulta]', error?.message || error);
        return { consulta: painelMemoria, historico: [painelMemoria, ...historicoDoCache(chave)] };
    }
}

async function persistirStatusSefazConsulta(chave, estab, dnCert, uf, opts, statusJaObtido) {
    try {
        if (statusJaObtido) {
            return await salvarConsultaSefaz(chave, estab, statusJaObtido);
        }
        const ultima = await buscarUltimaConsultaSefaz(chave);
        if (ultima && String(ultima.cStat) === '100' && !opts?.forceAtualizacao) {
            const historico = await buscarConsultasSefaz(chave);
            return { consulta: ultima, historico, origemCache: true };
        }
        const statusSefaz = await consultarStatusPorChave(chave, dnCert, uf, opts);
        return await salvarConsultaSefaz(chave, estab, statusSefaz);
    } catch (error) {
        console.warn('[SEFAZ persistir status XML]', error?.message || error);
        return null;
    }
}

// ─────────────────────────────────────────────────────────────
// API de consulta SEFAZ por chave
// ─────────────────────────────────────────────────────────────

/** GET /api/sefaz/diagnostico?cnpj=14digitos → diagnóstico de certificados visíveis */
app.get('/api/sefaz/diagnostico', async (req, res) => {
    try {
        const cnpj = String(req.query.cnpj || '').replace(/\D/g, '');
        const info = await diagnosticarCertificados(cnpj || null);
        return res.json(info);
    } catch (error) {
        console.error('[SEFAZ diagnostico]', error?.message || error);
        return res.status(500).json({ erro: error?.message || 'Falha ao diagnosticar.' });
    }
});

/** GET /api/sefaz/certificados → lista certificados do Windows (para seleção manual) */
app.get('/api/sefaz/certificados', async (_req, res) => {
    try {
        const { certificados, debug } = await listarCertificadosParaUI();
        if (!certificados || certificados.length === 0) {
            console.warn('[SEFAZ certificados] Lista vazia. Debug:', debug);
        }
        return res.json({ certificados: certificados || [], debug });
    } catch (error) {
        console.error('[SEFAZ certificados]', error?.message || error);
        return res.status(500).json({ erro: error?.message || 'Falha ao listar certificados.' });
    }
});

/** GET /api/nfe/buscar?chave=44digitos&estab=CNPJ14  → verifica existência no banco */
app.get('/api/nfe/buscar', async (req, res) => {
    const chave = String(req.query.chave || '').replace(/\D/g, '');
    const estab = cnpjEfetivo(req, req.query.estab);
    if (chave.length !== 44) {
        return res.status(400).json({ erro: 'Chave inválida. Informe os 44 dígitos.' });
    }
    try {
        const params = [chave];
        let sql = `SELECT IDNFE_XML, CHAVE, RAZAO, VALOR, EMISSAO, STATUS, TPNF, CNPJ_CPF, ESTAB
                   FROM nfe_xml n WHERE n.CHAVE = ?`;
        if (estab) {
            sql += ` AND ${sqlSoDigitos('n.ESTAB')} = ?`;
            params.push(estab);
        }
        sql += ' LIMIT 1';
        const [rows] = await pool.query(sql, params);
        if (!rows || rows.length === 0) {
            return res.json({ encontrado: false });
        }
        return res.json({ encontrado: true, nota: rows[0] });
    } catch (error) {
        console.error('[NFE buscar]', error?.message || error);
        return res.status(500).json({ erro: error?.message || 'Falha ao consultar base.' });
    }
});

/** POST /api/nfe/consultar-sefaz  body: { chave, estab, thumbprint? } → consulta SEFAZ e grava em nfe_xml */
app.post('/api/nfe/consultar-sefaz', async (req, res) => {
    const chaveRaw = (req.body && req.body.chave) || '';
    const estabRaw = (req.body && req.body.estab) || '';
    const thumbprint = ((req.body && req.body.thumbprint) || '').replace(/[^0-9A-Fa-f]/g, '') || null;
    const chave = String(chaveRaw).replace(/\D/g, '');
    const estab = cnpjEfetivo(req, estabRaw);

    if (chave.length !== 44) {
        return res.status(400).json({ erro: 'Chave de acesso inválida.' });
    }
    if (!estab) {
        return res.status(400).json({ erro: 'Informe o estabelecimento (CNPJ).' });
    }

    try {
        const [rowsEstab] = await pool.query(
            'SELECT CNPJ, CERTIFICADO_NFE, UF FROM ESTAB WHERE CNPJ = ? LIMIT 1',
            [estab]
        );
        if (!rowsEstab || rowsEstab.length === 0) {
            return res.status(400).json({ erro: `Estabelecimento "${estab}" não encontrado em ESTAB.` });
        }
        const { CERTIFICADO_NFE, UF, CNPJ: codEstab } = rowsEstab[0];
        if (!CERTIFICADO_NFE) {
            return res.status(400).json({
                erro: 'Campo CERTIFICADO_NFE não preenchido para este estabelecimento.'
            });
        }
        if (!UF) {
            return res.status(400).json({ erro: 'Campo UF não preenchido para este estabelecimento.' });
        }

        const [jaExiste] = await pool.query(
            'SELECT IDNFE_XML FROM nfe_xml WHERE CHAVE = ? AND ESTAB = ? LIMIT 1',
            [chave, codEstab]
        );
        const tpAmb = process.env.SEFAZ_TPAMB || '1';
        const optsSefaz = { tpAmb, thumbprint };

        if (jaExiste && jaExiste.length > 0) {
            const salvo = await persistirStatusSefazConsulta(chave, codEstab, CERTIFICADO_NFE, UF, optsSefaz);
            return res.json({
                origem: 'banco',
                mensagem: 'Esta chave já existe na base de dados.',
                idNfe: jaExiste[0].IDNFE_XML,
                consulta: salvo && salvo.consulta,
            });
        }

        const { xml, statusSefaz } = await consultarXmlPorChave(chave, CERTIFICADO_NFE, UF, optsSefaz);

        const [[maxIdRow]] = await pool.query(
            'SELECT COALESCE(MAX(IDNFE_XML), 0) AS maxId FROM nfe_xml'
        );
        const [[maxNsuRow]] = await pool.query(
            'SELECT COALESCE(MAX(NSU), 0) AS maxNsu FROM nfe_xml'
        );
        const proximoId = Number(maxIdRow?.maxId || 0) + 1;
        const proximoNsu = Number(maxNsuRow?.maxNsu || 0) + 1;

        const dados = extrairDadosNFe(xml, codEstab, proximoId, proximoNsu);

        await pool.query(
            `INSERT INTO nfe_xml
                (IDNFE_XML, NSU, CHAVE, RAZAO, TIPONFE, ESTAB, CNPJ_CPF, EMISSAO,
                 DHRECIBO, VALOR, TPNF, SITNFE, SITCONF, XML, STATUS, STATUS_MANIFESTO,
                 ERRO_MANIFESTO, ERRO, DATA_CIENCIA, DATA_MANIFESTO, PROTOCOLO_MANIFESTO)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [
                dados.IDNFE_XML, dados.NSU, dados.CHAVE,
                dados.RAZAO, dados.TIPONFE, dados.ESTAB,
                dados.CNPJ_CPF, dados.EMISSAO, dados.DHRECIBO,
                dados.VALOR, dados.TPNF, dados.SITNFE,
                dados.SITCONF, dados.XML, dados.STATUS,
                dados.STATUS_MANIFESTO, dados.ERRO_MANIFESTO, dados.ERRO,
                dados.DATA_CIENCIA, dados.DATA_MANIFESTO, dados.PROTOCOLO_MANIFESTO,
            ]
        );

        const salvo = await persistirStatusSefazConsulta(
            chave, codEstab, CERTIFICADO_NFE, UF, optsSefaz, statusSefaz
        );

        return res.json({
            origem: 'sefaz',
            idInserido: dados.IDNFE_XML,
            nsuInserido: dados.NSU,
            consulta: salvo && salvo.consulta,
            dados: {
                IDNFE_XML: dados.IDNFE_XML,
                NSU: dados.NSU,
                CHAVE: dados.CHAVE,
                RAZAO: dados.RAZAO,
                CNPJ_CPF: dados.CNPJ_CPF,
                VALOR: dados.VALOR,
                EMISSAO: dados.EMISSAO,
                STATUS: dados.STATUS,
                TPNF: dados.TPNF,
                ESTAB: dados.ESTAB,
            },
        });
    } catch (error) {
        console.error('[ConsultarSEFAZ]', error?.message || error);
        const fmt = formatarErroRespostaSefaz(error);
        return res.status(fmt.status).json(fmt.body);
    }
});

/**
 * POST /api/nfe/consultar-status-sefaz
 * body: { chave, estab, thumbprint? }
 * Consulta situação na SEFAZ e, se Cancelado, atualiza SAC.NFE_XML.SITNFE = 2.
 */
app.post('/api/nfe/consultar-status-sefaz', async (req, res) => {
    const chaveRaw = (req.body && req.body.chave) || '';
    const estabRaw = (req.body && req.body.estab) || '';
    const thumbprint = ((req.body && req.body.thumbprint) || '').replace(/[^0-9A-Fa-f]/g, '') || null;
    const chave = String(chaveRaw).replace(/\D/g, '');
    const estab = cnpjEfetivo(req, estabRaw);

    if (chave.length !== 44) {
        return res.status(400).json({ erro: 'Chave de acesso inválida.' });
    }
    if (!estab) {
        return res.status(400).json({ erro: 'Informe o estabelecimento (CNPJ).' });
    }

    try {
        const [rowsEstab] = await pool.query(
            'SELECT CNPJ, CERTIFICADO_NFE, UF FROM ESTAB WHERE CNPJ = ? LIMIT 1',
            [estab]
        );
        if (!rowsEstab || rowsEstab.length === 0) {
            return res.status(400).json({ erro: `Estabelecimento "${estab}" não encontrado em ESTAB.` });
        }
        const { CERTIFICADO_NFE, UF, CNPJ: codEstab } = rowsEstab[0];
        if (!CERTIFICADO_NFE) {
            return res.status(400).json({
                erro: 'Campo CERTIFICADO_NFE não preenchido para este estabelecimento.'
            });
        }
        if (!UF) {
            return res.status(400).json({ erro: 'Campo UF não preenchido para este estabelecimento.' });
        }

        const [rowsNfe] = await pool.query(
            'SELECT IDNFE_XML, SITNFE FROM nfe_xml WHERE CHAVE = ? AND ESTAB = ? LIMIT 1',
            [chave, codEstab]
        );
        const registroBanco = rowsNfe && rowsNfe.length > 0 ? rowsNfe[0] : null;
        const sitnfeAnterior = registroBanco ? Number(registroBanco.SITNFE) : null;

        const tpAmb = process.env.SEFAZ_TPAMB || '1';
        const forceAtualizacao = Boolean(req.body && req.body.force);

        const gate = limitadorConsultaProtocoloNfe.podeConsultar(chave, codEstab);
        if (!gate.permitido) {
            const msg =
                gate.motivo === 'bloqueio_656'
                    ? 'Consulta bloqueada localmente após rejeição 656 (consumo indevido). Aguarde 60 minutos antes de tentar novamente.'
                    : `Limite local: no máximo ${limitadorConsultaProtocoloNfe.MAX_POR_CHAVE} consultas da mesma chave por hora. Tente novamente após ${formatarRetryEm(gate.retryAtMs)}.`;
            return res.status(429).json({ erro: msg, codigo: gate.motivo, retryAt: gate.retryAt });
        }

        let statusSefaz;
        try {
            statusSefaz = await consultarStatusPorChave(chave, CERTIFICADO_NFE, UF, {
                tpAmb,
                thumbprint,
                forceAtualizacao,
            });
            limitadorConsultaProtocoloNfe.registrarConsultaRealizada(chave);
        } catch (error) {
            if (error instanceof ErroConsultaSefazProtocolo && (error.cStat === '656' || error.bloqueio656)) {
                limitadorConsultaProtocoloNfe.registrarBloqueio656(chave, codEstab);
            }
            throw error;
        }

        let atualizado = false;
        let sitnfeAtual = sitnfeAnterior;
        let mensagem = `Situação na SEFAZ: ${statusSefaz.label}.`;

        if (statusSefaz.situacao === 'cancelada') {
            if (registroBanco) {
                if (sitnfeAnterior !== 2) {
                    await pool.query(
                        'UPDATE nfe_xml SET SITNFE = 2 WHERE CHAVE = ? AND ESTAB = ?',
                        [chave, codEstab]
                    );
                    atualizado = true;
                    sitnfeAtual = 2;
                    mensagem = 'NF-e cancelada na SEFAZ. Registro atualizado: SITNFE = 2.';
                } else {
                    mensagem = 'NF-e cancelada na SEFAZ. O registro já estava com SITNFE = 2.';
                }
            } else {
                mensagem = 'NF-e cancelada na SEFAZ, porém não há registro em NFE_XML para este estabelecimento (nada foi alterado).';
            }
        } else if (!registroBanco) {
            mensagem += ' Não há registro em NFE_XML para este estabelecimento.';
        } else if (statusSefaz.situacao === 'autorizada') {
            mensagem += ' Nenhuma alteração no banco (somente cancelamento atualiza SITNFE).';
        } else if (statusSefaz.situacao === 'denegada') {
            mensagem += ' Nenhuma alteração no banco (situação denegada).';
        } else {
            mensagem += ' Nenhuma alteração no banco (situação não identificada como cancelada).';
        }

        const salvo = await salvarConsultaSefaz(chave, codEstab, statusSefaz);
        const painel = salvo.consulta || salvo;
        const historico = salvo.historico || [painel];
        if (statusSefaz.temCce) {
            mensagem += ' Há carta de correção (CCe) registrada.';
        }

        return res.json({
            situacaoSefaz: statusSefaz.situacao,
            situacaoLabel: statusSefaz.label,
            cStat: statusSefaz.cStat,
            xMotivo: statusSefaz.xMotivo,
            detalhe: statusSefaz.detalhe,
            ambiente: statusSefaz.ambiente || '',
            temCce: Boolean(statusSefaz.temCce),
            eventos: statusSefaz.eventos || [],
            consulta: painel,
            historico,
            existeNoBanco: !!registroBanco,
            idNfe: registroBanco ? registroBanco.IDNFE_XML : null,
            sitnfeAnterior,
            sitnfeAtual,
            atualizado,
            mensagem,
        });
    } catch (error) {
        console.error('[ConsultarStatusSEFAZ]', error?.message || error);
        const fmt = formatarErroRespostaSefaz(error);
        return res.status(fmt.status).json(fmt.body);
    }
});

/** GET /api/nfe/sefaz-consulta/:chave → última consulta de situação/eventos gravada */
app.get('/api/nfe/sefaz-consulta/:chave', async (req, res) => {
    const chave = String(req.params.chave || '').replace(/\D/g, '');
    if (chave.length !== 44) {
        return res.status(400).json({ erro: 'Chave de acesso inválida.' });
    }
    try {
        const historico = await buscarConsultasSefaz(chave);
        return res.json({ consulta: historico[0] || null, historico });
    } catch (error) {
        console.error('[SEFAZ consulta gravada]', error?.message || error);
        return res.status(500).json({ erro: error?.message || 'Falha ao ler consulta gravada.' });
    }
});

let tabelaConfCteOk = false;
async function garantirTabelaConfCte() {
    if (tabelaConfCteOk) return true;
    try {
        await getConfNfPool().query(`SELECT 1 FROM ${tabelaConfnf('conf_cte')} LIMIT 1`);
        tabelaConfCteOk = true;
        await garantirTabelaConfCteDistNsu();
        return true;
    } catch (_e) {
        try {
            await getConfNfPool().query(`
                CREATE TABLE IF NOT EXISTS ${tabelaConfnf('conf_cte')} (
                    id INT NOT NULL AUTO_INCREMENT,
                    chave_nfe VARCHAR(44) NOT NULL,
                    chave_cte VARCHAR(44) NOT NULL,
                    xml MEDIUMTEXT,
                    nct VARCHAR(20) DEFAULT NULL,
                    serie VARCHAR(5) DEFAULT NULL,
                    cnpj_emitente VARCHAR(14) DEFAULT NULL,
                    nome_emitente VARCHAR(120) DEFAULT NULL,
                    v_tprest DECIMAL(15,2) DEFAULT NULL,
                    dh_emi VARCHAR(40) DEFAULT NULL,
                    situacao VARCHAR(20) DEFAULT NULL,
                    situacao_label VARCHAR(120) DEFAULT NULL,
                    c_stat VARCHAR(10) DEFAULT NULL,
                    x_motivo VARCHAR(255) DEFAULT NULL,
                    vinculo_nfe TINYINT(1) NOT NULL DEFAULT 1,
                    consultado_em DATETIME NOT NULL,
                    PRIMARY KEY (id),
                    UNIQUE KEY uk_conf_cte_chaves (chave_nfe, chave_cte),
                    KEY idx_conf_cte_nfe (chave_nfe),
                    KEY idx_conf_cte_cte (chave_cte)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `);
            tabelaConfCteOk = true;
            await garantirTabelaConfCteDistNsu();
            return true;
        } catch (error) {
            console.error('[CT-e tabela]', error?.message || error);
            return false;
        }
    }
}

let tabelaConfCteDistNsuOk = false;
async function garantirTabelaConfCteDistNsu() {
    if (tabelaConfCteDistNsuOk) return true;
    try {
        await getConfNfPool().query(`
            CREATE TABLE IF NOT EXISTS ${tabelaConfnf('conf_cte_dist_nsu')} (
                cnpj VARCHAR(14) NOT NULL,
                ult_nsu VARCHAR(15) NOT NULL DEFAULT '000000000000000',
                atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (cnpj)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        tabelaConfCteDistNsuOk = true;
        return true;
    } catch (error) {
        console.warn('[CT-e dist NSU tabela]', error?.message || error);
        return false;
    }
}

async function lerUltNsuDistCte(cnpj) {
    const cnpj14 = String(cnpj || '').replace(/\D/g, '').slice(0, 14);
    if (cnpj14.length !== 14) return '000000000000000';
    if (!(await garantirTabelaConfCteDistNsu())) return '000000000000000';
    const [rows] = await getConfNfPool().query(
        `SELECT ult_nsu FROM ${tabelaConfnf('conf_cte_dist_nsu')} WHERE cnpj = ? LIMIT 1`,
        [cnpj14]
    );
    return rows?.[0]?.ult_nsu || '000000000000000';
}

async function gravarUltNsuDistCte(cnpj, ultNsu) {
    const cnpj14 = String(cnpj || '').replace(/\D/g, '').slice(0, 14);
    const nsu = String(ultNsu || '0').replace(/\D/g, '').padStart(15, '0').slice(-15);
    if (cnpj14.length !== 14) return;
    if (!(await garantirTabelaConfCteDistNsu())) return;
    await getConfNfPool().query(
        `INSERT INTO ${tabelaConfnf('conf_cte_dist_nsu')} (cnpj, ult_nsu) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE ult_nsu = VALUES(ult_nsu), atualizado_em = NOW()`,
        [cnpj14, nsu]
    );
}

function optsDistCteSefaz() {
    return {
        lerUltNsu: lerUltNsuDistCte,
        gravarUltNsu: gravarUltNsuDistCte,
    };
}

function xmlCteTemInfCte(xml) {
    return /<infCte\b/i.test(String(xml || ''));
}

async function obterEstabCertificadoParaNfe(chaveNfe, estabPreferido) {
    const chave = String(chaveNfe || '').replace(/\D/g, '');
    const estab = String(estabPreferido || '').replace(/\D/g, '');
    if (estab) {
        const [rowsEstab] = await pool.query(
            'SELECT CNPJ, CERTIFICADO_NFE, UF FROM ESTAB WHERE CNPJ = ? LIMIT 1',
            [estab]
        );
        if (rowsEstab?.[0]?.CERTIFICADO_NFE) return rowsEstab[0];
    }
    const [rowsNfe] = await pool.query(
        'SELECT ESTAB FROM nfe_xml WHERE CHAVE = ? ORDER BY IDNFE_XML DESC LIMIT 1',
        [chave]
    );
    const estabNfe = String(rowsNfe?.[0]?.ESTAB || '').replace(/\D/g, '');
    if (!estabNfe) return null;
    const [rowsEstab] = await pool.query(
        'SELECT CNPJ, CERTIFICADO_NFE, UF FROM ESTAB WHERE CNPJ = ? LIMIT 1',
        [estabNfe]
    );
    return rowsEstab?.[0] || null;
}

/** Garante procCTe (infCte) no CONFNF — reconsulta SEFAZ/Dist se necessário. */
async function obterXmlCteCompleto(chaveNfe, chaveCte, opts = {}) {
    if (!(await garantirTabelaConfCte())) {
        throw new Error('Tabela conf_cte indisponível.');
    }
    const [rows] = await getConfNfPool().query(
        `SELECT xml FROM ${tabelaConfnf('conf_cte')} WHERE chave_nfe = ? AND chave_cte = ? LIMIT 1`,
        [chaveNfe, chaveCte]
    );
    const xmlAtual = rows?.[0]?.xml;
    if (xmlCteTemInfCte(xmlAtual)) return String(xmlAtual);

    const estabRow = await obterEstabCertificadoParaNfe(chaveNfe, opts.estab);
    if (!estabRow?.CERTIFICADO_NFE) {
        throw new Error('Certificado do estabelecimento não encontrado para baixar o XML completo do CT-e.');
    }
    const tpAmb = process.env.SEFAZ_TPAMB || '1';
    const dados = await consultarXmlCtePorChave(chaveCte, estabRow.CERTIFICADO_NFE, estabRow.UF, {
        tpAmb,
        thumbprint: opts.thumbprint || null,
        chaveNfe,
        ...optsDistCteSefaz(),
    });
    dados.chave = chaveCte;
    await salvarCteVinculado(chaveNfe, dados);
    if (!xmlCteTemInfCte(dados.xml)) {
        throw new Error(
            'A SEFAZ não disponibilizou o XML completo do CT-e para este CNPJ (Distribuição DFe). ' +
                'Verifique se o estabelecimento consta como tomador/destinatário/remetente no CT-e.'
        );
    }
    return String(dados.xml);
}

async function gerarDacteViaMeuDanfe(chaveCte) {
    if (!DANFE_API_KEY) return null;
    try {
        await danfeClient.put(`/fd/add/${chaveCte}`);
    } catch (error) {
        const status = error?.response?.status;
        if (status !== 409 && status !== 422) {
            console.warn('[CT-e DACTE MeuDanfe add]', error?.response?.data || error.message);
            return null;
        }
    }
    try {
        const pdfResponse = await danfeClient.get(`/fd/get/da/${chaveCte}`, {
            responseType: 'arraybuffer',
            headers: { Accept: 'application/pdf' },
        });
        return {
            buffer: Buffer.from(pdfResponse.data),
            filename: `dacte-${chaveCte}.pdf`,
        };
    } catch (error) {
        console.warn('[CT-e DACTE MeuDanfe get]', error?.response?.data || error.message);
        return null;
    }
}

function extrairChaveCteDoXml(xml) {
    const s = String(xml || '');
    const m =
        s.match(/<chCTe>\s*(\d{44})\s*<\/chCTe>/i) ||
        s.match(/<infCte[^>]+Id="CTe(\d{44})"/i) ||
        s.match(/Id="CTe(\d{44})"/i);
    return m ? m[1] : '';
}

function chaveCteEfetiva(row) {
    const gravada = String(row.chave_cte || '').replace(/\D/g, '');
    if (gravada.length === 44) return gravada;
    const doXml = extrairChaveCteDoXml(row.xml);
    return doXml.length === 44 ? doXml : gravada;
}

function resumoCteRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        chaveNfe: row.chave_nfe,
        chaveCte: chaveCteEfetiva(row),
        nct: row.nct,
        serie: row.serie,
        cnpjEmitente: row.cnpj_emitente,
        nomeEmitente: row.nome_emitente,
        vTPrest: row.v_tprest,
        dhEmi: row.dh_emi,
        situacao: row.situacao,
        situacaoLabel: row.situacao_label,
        cStat: row.c_stat,
        xMotivo: row.x_motivo,
        vinculoNfe: Number(row.vinculo_nfe) === 1,
        consultadoEm: row.consultado_em,
    };
}

async function sugerirChavesCteDaNfe(chaveNfe) {
    try {
        const [rows] = await pool.query('SELECT XML FROM nfe_xml WHERE CHAVE = ? LIMIT 1', [chaveNfe]);
        return extrairChavesCteDeXmlNfe(rows?.[0]?.XML || '', chaveNfe);
    } catch (_e) {
        return [];
    }
}

async function listarCtesDaNfe(chaveNfe) {
    if (!(await garantirTabelaConfCte())) return [];
    const [rows] = await getConfNfPool().query(
        `SELECT id, chave_nfe, chave_cte, xml, nct, serie, cnpj_emitente, nome_emitente, v_tprest, dh_emi,
                situacao, situacao_label, c_stat, x_motivo, vinculo_nfe,
                DATE_FORMAT(consultado_em, '%Y-%m-%dT%H:%i:%s') AS consultado_em
         FROM ${tabelaConfnf('conf_cte')}
         WHERE chave_nfe = ?
         ORDER BY consultado_em DESC, id DESC`,
        [chaveNfe]
    );
    for (const row of rows || []) {
        const efetiva = chaveCteEfetiva(row);
        const gravada = String(row.chave_cte || '').replace(/\D/g, '');
        if (efetiva.length === 44 && efetiva !== gravada && row.id) {
            getConfNfPool()
                .query(
                    `UPDATE ${tabelaConfnf('conf_cte')} SET chave_cte = ? WHERE id = ? AND chave_nfe = ?`,
                    [efetiva, row.id, chaveNfe]
                )
                .catch((err) => console.warn('[CT-e] correção chave_cte:', err?.message || err));
            row.chave_cte = efetiva;
        }
    }
    return (rows || []).map(resumoCteRow);
}

async function salvarCteVinculado(chaveNfe, dados) {
    if (!(await garantirTabelaConfCte())) {
        throw new Error('Não foi possível criar/acessar a tabela conf_cte no CONFNF.');
    }
    const chaveCte = extrairChaveCteDoXml(dados.xml) || String(dados.chave || '').replace(/\D/g, '');
    if (chaveCte.length !== 44) {
        throw new Error('Chave do CT-e inválida após consulta. Informe os 44 dígitos e consulte novamente.');
    }
    const chavesNfeXml = Array.isArray(dados.chavesNfe) ? dados.chavesNfe : [];
    const vinculo = chavesNfeXml.includes(chaveNfe) || String(dados.xml || '').includes(chaveNfe) ? 1 : 0;
    const vPrest = dados.vTPrest != null && dados.vTPrest !== '' ? Number(dados.vTPrest) : null;
    await getConfNfPool().query(
        `INSERT INTO ${tabelaConfnf('conf_cte')}
            (chave_nfe, chave_cte, xml, nct, serie, cnpj_emitente, nome_emitente, v_tprest, dh_emi,
             situacao, situacao_label, c_stat, x_motivo, vinculo_nfe, consultado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE
            xml = VALUES(xml),
            nct = VALUES(nct),
            serie = VALUES(serie),
            cnpj_emitente = VALUES(cnpj_emitente),
            nome_emitente = VALUES(nome_emitente),
            v_tprest = VALUES(v_tprest),
            dh_emi = VALUES(dh_emi),
            situacao = VALUES(situacao),
            situacao_label = VALUES(situacao_label),
            c_stat = VALUES(c_stat),
            x_motivo = VALUES(x_motivo),
            vinculo_nfe = VALUES(vinculo_nfe),
            consultado_em = NOW()`,
        [
            chaveNfe,
            chaveCte,
            dados.xml || null,
            dados.nct || null,
            dados.serie || null,
            dados.cnpjEmitente || null,
            dados.nomeEmitente ? String(dados.nomeEmitente).slice(0, 120) : null,
            Number.isFinite(vPrest) ? vPrest : null,
            dados.dhEmi || null,
            dados.situacao || null,
            dados.situacaoLabel ? String(dados.situacaoLabel).slice(0, 120) : null,
            dados.cStat || null,
            dados.xMotivo ? String(dados.xMotivo).slice(0, 255) : null,
            vinculo,
        ]
    );
    const lista = await listarCtesDaNfe(chaveNfe);
    return {
        cte: lista.find((c) => c.chaveCte === chaveCte) || null,
        ctes: lista,
        vinculoNfe: vinculo === 1,
    };
}

/** GET /api/nfe/cte/:chaveNfe → CT-es gravados no CONFNF para esta NF-e */
app.get('/api/nfe/cte/:chaveNfe', async (req, res) => {
    const chaveNfe = String(req.params.chaveNfe || '').replace(/\D/g, '');
    if (chaveNfe.length !== 44) {
        return res.status(400).json({ erro: 'Chave da NF-e inválida.' });
    }
    try {
        const [ctes, sugestoes] = await Promise.all([
            listarCtesDaNfe(chaveNfe),
            sugerirChavesCteDaNfe(chaveNfe),
        ]);
        return res.json({ ctes, sugestoes });
    } catch (error) {
        console.error('[CT-e listar]', error?.message || error);
        return res.status(500).json({ erro: error?.message || 'Falha ao listar CT-es.' });
    }
});

/** POST /api/nfe/cte/consultar  body: { chaveNfe, chaveCte, estab, thumbprint? } */
app.post('/api/nfe/cte/consultar', async (req, res) => {
    const chaveNfe = String((req.body && req.body.chaveNfe) || '').replace(/\D/g, '');
    const chaveCte = String((req.body && req.body.chaveCte) || '').replace(/\D/g, '');
    const thumbprint = ((req.body && req.body.thumbprint) || '').replace(/[^0-9A-Fa-f]/g, '') || null;
    const estab = cnpjEfetivo(req, (req.body && req.body.estab) || '');
    if (chaveNfe.length !== 44) {
        return res.status(400).json({ erro: 'Chave da NF-e inválida.' });
    }
    if (chaveCte.length !== 44) {
        return res.status(400).json({ erro: 'Informe a chave do CT-e com 44 dígitos.' });
    }
    if (!estab) {
        return res.status(400).json({ erro: 'Estabelecimento (CNPJ) não identificado para consultar a SEFAZ.' });
    }
    try {
        const [rowsEstab] = await pool.query(
            'SELECT CNPJ, CERTIFICADO_NFE, UF FROM ESTAB WHERE CNPJ = ? LIMIT 1',
            [estab]
        );
        if (!rowsEstab || rowsEstab.length === 0) {
            return res.status(400).json({ erro: `Estabelecimento "${estab}" não encontrado em ESTAB.` });
        }
        const { CERTIFICADO_NFE, UF } = rowsEstab[0];
        if (!CERTIFICADO_NFE) {
            return res.status(400).json({ erro: 'Campo CERTIFICADO_NFE não preenchido para este estabelecimento.' });
        }
        const tpAmb = process.env.SEFAZ_TPAMB || '1';
        const dados = await consultarXmlCtePorChave(chaveCte, CERTIFICADO_NFE, UF, {
            tpAmb,
            thumbprint,
            chaveNfe,
            ...optsDistCteSefaz(),
        });
        dados.chave = chaveCte;
        const salvo = await salvarCteVinculado(chaveNfe, dados);
        let mensagem = `CT-e ${dados.situacaoLabel || 'consultado'} e gravado no CONFNF junto desta NF-e.`;
        if (!salvo.vinculoNfe) {
            mensagem += ' Atenção: o XML do CT-e não cita esta chave de NF-e. O vínculo foi gravado mesmo assim pela consulta nesta tela.';
        }
        return res.json({
            mensagem,
            cte: salvo.cte,
            ctes: salvo.ctes,
            vinculoNfe: salvo.vinculoNfe,
        });
    } catch (error) {
        console.error('[CT-e consultar]', error?.message || error);
        const fmt = formatarErroRespostaSefaz(error);
        return res.status(fmt.status || 500).json(fmt.body || { erro: error?.message || 'Falha ao consultar CT-e.' });
    }
});

app.get('/api/nfe/cte/:chaveNfe/:chaveCte/xml', async (req, res) => {
    const chaveNfe = String(req.params.chaveNfe || '').replace(/\D/g, '');
    const chaveCte = String(req.params.chaveCte || '').replace(/\D/g, '');
    if (chaveNfe.length !== 44 || chaveCte.length !== 44) {
        return res.status(400).json({ erro: 'Chaves inválidas.' });
    }
    try {
        if (!(await garantirTabelaConfCte())) {
            return res.status(500).json({ erro: 'Tabela conf_cte indisponível.' });
        }
        let xml;
        try {
            xml = await obterXmlCteCompleto(chaveNfe, chaveCte, {
                estab: cnpjEfetivo(req, req.query?.estab || ''),
                thumbprint: (req.query?.thumbprint || '').replace(/[^0-9A-Fa-f]/g, '') || null,
            });
        } catch (error) {
            const msg = error?.message || 'Falha ao obter XML do CT-e.';
            if (/não disponibilizou|Certificado/.test(msg)) {
                return res.status(422).json({ erro: msg });
            }
            throw error;
        }
        if (!xml) {
            return res.status(404).json({ erro: 'XML do CT-e não encontrado. Consulte o CT-e antes de baixar.' });
        }
        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="cte-${chaveCte}.xml"`);
        return res.send(xml);
    } catch (error) {
        console.error('[CT-e XML]', error?.message || error);
        return res.status(500).json({ erro: error?.message || 'Falha ao baixar XML do CT-e.' });
    }
});

app.get('/api/nfe/cte/:chaveNfe/:chaveCte/dacte', async (req, res) => {
    const chaveNfe = String(req.params.chaveNfe || '').replace(/\D/g, '');
    const chaveCte = String(req.params.chaveCte || '').replace(/\D/g, '');
    if (chaveNfe.length !== 44 || chaveCte.length !== 44) {
        return res.status(400).json({ error: 'Chaves inválidas.' });
    }
    if (!DANFE_API_KEY) {
        return res.status(500).json({ error: 'API key do documento auxiliar não configurada.' });
    }
    try {
        if (!(await garantirTabelaConfCte())) {
            return res.status(500).json({ error: 'Tabela conf_cte indisponível.' });
        }
        let xml;
        try {
            xml = await obterXmlCteCompleto(chaveNfe, chaveCte, {
                estab: cnpjEfetivo(req, req.query?.estab || ''),
                thumbprint: (req.query?.thumbprint || '').replace(/[^0-9A-Fa-f]/g, '') || null,
            });
        } catch (error) {
            const msg = error?.message || 'Falha ao obter XML do CT-e.';
            if (/não disponibilizou|Certificado/.test(msg)) {
                return res.status(422).json({ error: msg });
            }
            throw error;
        }
        if (!xml) {
            return res.status(404).json({ error: 'XML do CT-e não encontrado. Consulte o CT-e antes de gerar o DACTE.' });
        }
        let conversao = await gerarDacteViaXml(xml, chaveCte);
        if (!conversao?.buffer) {
            conversao = await gerarDacteViaMeuDanfe(chaveCte);
        }
        if (!conversao?.buffer) {
            return res.status(502).json({
                error: 'Não foi possível gerar o DACTE. Confirme se o XML completo do CT-e está disponível na Distribuição DFe.',
            });
        }
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${conversao.filename}"`);
        return res.send(conversao.buffer);
    } catch (error) {
        console.error('[CT-e DACTE]', error?.message || error);
        return res.status(500).json({ error: error?.message || 'Falha ao gerar DACTE.' });
    }
});

app.get('/xml/:chave', async (req, res) => {
    const { chave } = req.params;
    
    if (!/^\d{44}$/.test(chave)) {
        return res.status(400).json({ error: 'Informe uma chave com 44 dígitos.' });
    }

    try {
        const [rows] = await pool.query(
            'SELECT XML FROM nfe_xml WHERE CHAVE = ? LIMIT 1',
            [chave]
        );
        
        if (!rows || rows.length === 0 || !rows[0]?.XML) {
            return res.status(404).json({ error: 'XML não encontrado no banco de dados para esta chave.' });
        }

        const xmlData = rows[0].XML;
        const filename = `nfe-${chave}.xml`;
        
        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(xmlData);
    } catch (error) {
        console.error('Erro ao baixar XML do banco de dados:', error);
        return res.status(500).json({ error: 'Falha ao recuperar XML do banco de dados.' });
    }
});

app.get('/xml-editar/:chave', async (req, res) => {
    const { chave } = req.params;
    
    if (!/^\d{44}$/.test(chave)) {
        return res.status(400).json({ error: 'Informe uma chave com 44 dígitos.' });
    }

    try {
        const [rows] = await pool.query(
            'SELECT XML FROM nfe_xml WHERE CHAVE = ? LIMIT 1',
            [chave]
        );
        
        if (!rows || rows.length === 0 || !rows[0]?.XML) {
            return res.status(404).json({ error: 'XML não encontrado no banco de dados para esta chave.' });
        }

        const xmlData = rows[0].XML;
        return res.json({ xml: xmlData, chave });
    } catch (error) {
        console.error('Erro ao buscar XML para edição:', error);
        return res.status(500).json({ error: 'Falha ao recuperar XML do banco de dados.' });
    }
});

app.post('/xml-salvar/:chave', async (req, res) => {
    const { chave } = req.params;
    const { xml } = req.body;
    
    if (!/^\d{44}$/.test(chave)) {
        return res.status(400).json({ error: 'Informe uma chave com 44 dígitos.' });
    }

    if (!xml || typeof xml !== 'string') {
        return res.status(400).json({ error: 'XML inválido ou não fornecido.' });
    }

    // Log do tamanho do XML para debug
    const xmlSizeMB = (Buffer.byteLength(xml, 'utf8') / (1024 * 1024)).toFixed(2);
    console.log(`Tentando salvar XML de ${xmlSizeMB}MB para chave: ${chave}`);

    try {
        // Validar se o XML está bem formado antes de salvar
        if (xml2js) {
            try {
                await xml2js.parseStringPromise(xml);
            } catch (parseError) {
                return res.status(400).json({ error: 'XML malformado: ' + parseError.message });
            }
        }

        // Atualizar XML no banco
        await pool.query(
            'UPDATE nfe_xml SET XML = ? WHERE CHAVE = ?',
            [xml, chave]
        );

        console.log(`XML atualizado com sucesso (${xmlSizeMB}MB) para chave: ${chave}`);
        return res.json({ success: true, message: 'XML salvo com sucesso.' });
    } catch (error) {
        console.error('Erro ao salvar XML:', error);
        if (error.code === 'ER_NET_PACKET_TOO_LARGE') {
            return res.status(413).json({ error: `XML muito grande para o banco de dados. Tamanho: ${xmlSizeMB}MB. Verifique a configuração max_allowed_packet do MySQL.` });
        }
        return res.status(500).json({ error: 'Falha ao salvar XML no banco de dados: ' + error.message });
    }
});

// Busca de produtos (embalagem + produto) para vinculação no modal de autorização de recepção
app.get('/produtos/buscar', async (req, res) => {
    const q = (req.query.q || req.query.query || '').trim();
    if (!q || q.length < 2) {
        return res.json([]);
    }
    const pool = getPool();
    const termo = '%' + q.replace(/%/g, '\\%').replace(/_/g, '\\_') + '%';
    try {
        const [rows] = await pool.query(
            `SELECT embalagem.CODPRODUTO AS plu,
                    COALESCE(produto.descricao, produto.DESCRICAO, '') AS descricao,
                    COALESCE(embalagem.UNIDADE, embalagem.Unidade, produto.UNIDADE, produto.Unidade, '') AS unidade
             FROM embalagem
             LEFT JOIN produto ON produto.codigo = embalagem.PRODUTO
             WHERE embalagem.CODPRODUTO LIKE ?
                OR embalagem.BARRA1 LIKE ?
                OR embalagem.BARRA2 LIKE ?
                OR embalagem.BARRA3 LIKE ?
                OR COALESCE(produto.descricao, produto.DESCRICAO, '') LIKE ?
             ORDER BY embalagem.CODPRODUTO
             LIMIT 30`,
            [termo, termo, termo, termo, termo]
        );
        const list = (rows || []).map(r => ({
            plu: r.plu != null ? String(r.plu).trim() : '',
            descricao: (r.descricao != null ? String(r.descricao).trim() : '') || '',
            unidade: (r.unidade != null ? String(r.unidade).trim() : '') || ''
        }));
        return res.json(list);
    } catch (err) {
        console.error('Erro ao buscar produtos:', err);
        return res.status(500).json({ error: 'Erro ao buscar produtos no sistema.' });
    }
});

app.get('/detalhes/:chave', async (req, res) => {
    const { chave } = req.params;
    
    if (!/^\d{44}$/.test(chave)) {
        return res.status(400).json({ error: 'Informe uma chave com 44 dígitos.' });
    }

    if (!xml2js) {
        return res.status(503).json({ 
            error: 'Módulo xml2js não está instalado. Execute: npm install xml2js e reinicie o servidor.' 
        });
    }

    try {
        const [rows] = await pool.query(
            'SELECT XML, ESTAB, SITNFE FROM nfe_xml WHERE CHAVE = ? LIMIT 1',
            [chave]
        );
        
        if (!rows || rows.length === 0 || !rows[0]?.XML) {
            return res.status(404).json({ error: 'XML não encontrado no banco de dados para esta chave.' });
        }

        const xmlData = rows[0].XML;
        const estabNfe = rows[0].ESTAB != null ? String(rows[0].ESTAB).trim() : '';
        const sitnfe = rows[0].SITNFE != null ? Number(rows[0].SITNFE) : null;
        const parser = new xml2js.Parser({ 
            explicitArray: false, 
            mergeAttrs: true,
            ignoreAttrs: false,
            trim: true,
            explicitRoot: false
        });
        const resultado = await parser.parseStringPromise(xmlData);
        
        // Extrair informações da NF-e - tentar diferentes estruturas (XML padrão: nfeProc > NFe > infNFe)
        let nfe = {};
        if (resultado.nfeProc?.NFe?.infNFe) {
            nfe = resultado.nfeProc.NFe.infNFe;
        } else if (resultado.NFe?.infNFe) {
            nfe = resultado.NFe.infNFe;
        } else if (resultado.nfeProc?.infNFe) {
            nfe = resultado.nfeProc.infNFe;
        } else if (resultado.infNFe) {
            nfe = resultado.infNFe;
        } else if (resultado.nfeProc?.nfe?.infNFe) {
            nfe = resultado.nfeProc.nfe.infNFe;
        } else if (resultado.nfe?.infNFe) {
            nfe = resultado.nfe.infNFe;
        }
        
        const ide = nfe.ide || {};
        const emit = nfe.emit || {};
        const dest = nfe.dest || {};
        const total = nfe.total?.ICMSTot || nfe.total || {};
        const produtos = [];
        
        // Extrair produtos - pode estar como array ou objeto único
        let det = nfe.det || [];
        if (!Array.isArray(det)) {
            det = det ? [det] : [];
        }
        
        det.forEach((item, index) => {
            if (!item) return;
            
            const prod = item.prod || {};
            const imposto = item.imposto || {};
            
            // ICMS pode ter diferentes tipos (ICMS00, ICMS10, ICMS20, ICMS30, ICMS40, ICMS51, ICMS60, ICMS70, ICMS90, ICMS102, ICMS500)
            let icms = {};
            if (imposto.ICMS) {
                // Se ICMS é um array, pegar o primeiro elemento
                let icmsObj = Array.isArray(imposto.ICMS) ? imposto.ICMS[0] : imposto.ICMS;
                
                if (icmsObj && typeof icmsObj === 'object') {
                    // Tentar encontrar qualquer tipo de ICMS
                    const icmsTypes = ['ICMS00', 'ICMS10', 'ICMS20', 'ICMS30', 'ICMS40', 'ICMS41', 'ICMS50', 'ICMS51', 'ICMS60', 'ICMS70', 'ICMS90', 'ICMS102', 'ICMS500', 'ICMSPart', 'ICMSST', 'ICMSSN101', 'ICMSSN102', 'ICMSSN103', 'ICMSSN201', 'ICMSSN202', 'ICMSSN203', 'ICMSSN300', 'ICMSSN400', 'ICMSSN500', 'ICMSSN900'];
                    for (const type of icmsTypes) {
                        if (icmsObj[type]) {
                            const icmsData = Array.isArray(icmsObj[type]) ? icmsObj[type][0] : icmsObj[type];
                            if (icmsData && typeof icmsData === 'object') {
                                icms = icmsData;
                                break;
                            }
                        }
                    }
                    // Se não encontrou nenhum tipo específico, pegar o primeiro disponível
                    if (Object.keys(icms).length === 0) {
                        const icmsKeys = Object.keys(icmsObj).filter(key => 
                            icmsObj[key] && 
                            typeof icmsObj[key] === 'object' && 
                            !Array.isArray(icmsObj[key]) &&
                            (icmsObj[key].orig !== undefined || icmsObj[key].CST !== undefined || icmsObj[key].CSOSN !== undefined || icmsObj[key].csosn !== undefined || icmsObj[key].vBC !== undefined)
                        );
                        if (icmsKeys.length > 0) {
                            const firstKey = icmsKeys[0];
                            icms = icmsObj[firstKey];
                        } else {
                            // Última tentativa: pegar qualquer objeto que não seja array
                            const allKeys = Object.keys(icmsObj);
                            for (const key of allKeys) {
                                if (icmsObj[key] && typeof icmsObj[key] === 'object' && !Array.isArray(icmsObj[key])) {
                                    icms = icmsObj[key];
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            
            // (Debug ICMS removido - use DEBUG_FISCAL=1 para diagnóstico fiscal)
            
            // IPI pode ser IPITrib ou IPINT
            const ipi = imposto.IPI || {};
            const ipiTrib = ipi.IPITrib || {};
            const ipiNt = ipi.IPINT || {};
            
            // PIS pode ter diferentes tipos
            const pis = imposto.PIS || {};
            const pisAliq = pis.PISAliq || {};
            const pisQtde = pis.PISQtde || {};
            const pisSt = pis.PISST || {};
            const pisObj = pisAliq.cst ? pisAliq : (pisQtde.cst ? pisQtde : pisSt);
            
            // COFINS pode ter diferentes tipos
            const cofins = imposto.COFINS || {};
            const cofinsAliq = cofins.COFINSAliq || {};
            const cofinsQtde = cofins.COFINSQtde || {};
            const cofinsSt = cofins.COFINSST || {};
            const cofinsObj = cofinsAliq.cst ? cofinsAliq : (cofinsQtde.cst ? cofinsQtde : cofinsSt);
            
            // IBSCBS (Reforma tributária / IBS–CBS): cClassTrib no item
            let ibscbsNode = imposto.IBSCBS;
            if (Array.isArray(ibscbsNode)) ibscbsNode = ibscbsNode[0];
            ibscbsNode = ibscbsNode && typeof ibscbsNode === 'object' ? ibscbsNode : {};
            const cClassTribRaw = ibscbsNode.cClassTrib ?? ibscbsNode.CClassTrib ?? '';
            const cClassTribStr =
                cClassTribRaw !== null && cClassTribRaw !== undefined ? String(cClassTribRaw).trim() : '';
            
            produtos.push({
                item: index + 1,
                codigo: prod.cProd || '',
                ean: prod.cEAN || prod.cEANTrib || '',
                eanComercial: prod.cEAN || '',
                eanTributavel: prod.cEANTrib || '',
                descricao: prod.xProd || '',
                ncm: prod.NCM || '',
                cest: prod.CEST || '',
                indEscala: prod.indEscala || '',
                cfop: prod.CFOP || '',
                infAdProd: item.infAdProd || '',
                unidade: prod.uCom || '',
                quantidade: parseFloat(prod.qCom || prod.qTrib || 0),
                quantidadeTrib: parseFloat(prod.qTrib || prod.qCom || 0),
                valorUnitario: parseFloat(prod.vUnCom || prod.vUnTrib || 0),
                valorUnitarioTrib: parseFloat(prod.vUnTrib || prod.vUnCom || 0),
                valorTotal: parseFloat(prod.vProd || 0),
                valorFrete: parseFloat(prod.vFrete || 0),
                valorSeguro: parseFloat(prod.vSeg || 0),
                valorDesconto: parseFloat(prod.vDesc || 0),
                valorOutros: parseFloat(prod.vOutro || 0),
                unidadeTrib: prod.uTrib || prod.uCom || '',
                indTot: prod.indTot || '',
                xPed: prod.xPed || '',
                nItemPed: prod.nItemPed || '',
                // Detalhes ICMS
                icmsOrig: icms.orig || '',
                icmsCST: icms.CST || '',
                icmsCSOSN: icms.CSOSN || '',
                icmsModBC: icms.modBC || '',
                icmsRedBC: parseFloat(icms.pRedBC || 0),
                baseCalculoICMS: parseFloat(icms.vBC || 0),
                aliquotaICMS: parseFloat(icms.pICMS || 0),
                valorICMS: parseFloat(icms.vICMS || 0),
                // FCP (Fundo de Combate à Pobreza)
                baseCalculoFCP: parseFloat(icms.vBCFCP || 0),
                aliquotaFCP: parseFloat(icms.pFCP || 0),
                valorFCP: parseFloat(icms.vFCP || 0),
                // ICMS ST (Substituição Tributária)
                icmsModBCST: icms.modBCST || '',
                percentualMVA: parseFloat(icms.pMVAST || 0),
                baseCalculoICMSST: parseFloat(icms.vBCST || 0),
                aliquotaICMSST: parseFloat(icms.pICMSST || 0),
                valorICMSST: parseFloat(icms.vICMSST || 0),
                // FCP ST (Fundo de Combate à Pobreza - ST)
                baseCalculoFCPST: parseFloat(icms.vBCFCPST || 0),
                aliquotaFCPST: parseFloat(icms.pFCPST || 0),
                valorFCPST: parseFloat(icms.vFCPST || 0),
                // ICMS60 (ICMS cobrado anteriormente por substituição tributária)
                baseCalculoICMSSTRet: parseFloat(icms.vBCSTRet || 0),
                aliquotaICMSSTRet: parseFloat(icms.pST || 0),
                valorICMSSubstituto: parseFloat(icms.vICMSSubstituto || 0),
                valorICMSSTRet: parseFloat(icms.vICMSSTRet || 0),
                pCredSN: parseFloat(icms.pCredSN || 0),
                vCredICMSSN: parseFloat(icms.vCredICMSSN || 0),
                // Detalhes IPI
                ipiCEnq: ipi.cEnq || '',
                ipiCST: ipiTrib.CST || ipiNt.CST || '',
                baseCalculoIPI: parseFloat(ipiTrib.vBC || 0),
                aliquotaIPI: parseFloat(ipiTrib.pIPI || 0),
                valorIPI: parseFloat(ipiTrib.vIPI || ipiNt.vIPI || 0),
                // Detalhes PIS
                pisCST: pisObj.CST || '',
                baseCalculoPIS: parseFloat(pisObj.vBC || 0),
                aliquotaPIS: parseFloat(pisObj.pPIS || 0),
                valorPIS: parseFloat(pisObj.vPIS || 0),
                // Detalhes COFINS
                cofinsCST: cofinsObj.CST || '',
                baseCalculoCOFINS: parseFloat(cofinsObj.vBC || 0),
                aliquotaCOFINS: parseFloat(cofinsObj.pCOFINS || 0),
                valorCOFINS: parseFloat(cofinsObj.vCOFINS || 0),
                // IBS/CBS (XML)
                cClassTrib: cClassTribStr,
                // Código de Benefício Fiscal (cBenef)
                cBenef: (prod.cBenef || prod.CBenef || '').toString().trim()
            });
        });

        // Buscar dados do ERP na tabela itemcomp
        const cnpjEmitente = (emit.CNPJ || emit.CPF || '').replace(/\D/g, '').padStart(14, '0');
        const numeroNF = ide.nNF ? String(ide.nNF).trim() : '';
        const cnpjDestinatario = (dest.CNPJ || dest.CPF || '').replace(/\D/g, '').padStart(14, '0');
        const ufEmitente = String(emit.enderEmit?.UF || emit.enderEmit?.uf || emit.UF || emit.uf || '').trim().toUpperCase();
        const ufDestinatario = String(dest.enderDest?.UF || dest.enderDest?.uf || dest.UF || dest.uf || '').trim().toUpperCase();
        
        // Parear itens do ERP com produtos do XML por código (XML codigo = itemcomp.reffor)
        if (cnpjEmitente && numeroNF && cnpjDestinatario) {
            try {
                // Buscar itens do ERP - tentar com número como string e como número
                // Incluir JOIN com embalagem, produto e tabela para obter informações fiscais e NCM
                // Relação: itemcomp → embalagem → produto → tabela
                // itemcomp.NSU → embalagem.CODPRODUTO
                // embalagem.PRODUTO → produto.codigo
                // produto.fiscal → tabela.codigo
                const [itensRows] = await pool.query(
                    `SELECT itemcomp.DESCONTO AS ic_desconto,
                            itemcomp.ODA AS ic_oda,
                            itemcomp.*, 
                            produto.classificacao as produto_ncm,
                            produto.classificacao as produto_classificacao,
                                        produto.ATRIB as produto_atrib,
                            tabela.codigo as tabela_codigo,
                            tabela.descricao as tabela_descricao,
                            fiscal.IMPOSTOS as fiscal_imposto,
                            fiscal_st.IMPOSTO as fiscal_imposto_st,
                            embalagem.BARRA1 as embalagem_barra1,
                            embalagem.BARRA2 as embalagem_barra2,
                            embalagem.BARRA3 as embalagem_barra3,
                            embalagem.NCM as embalagem_ncm,
                            embalagem.CEST as embalagem_cest,
                            embalagem.TRIB_CBS_IBS as embalagem_trib_cbs_ibs,
                            produto.CEST as produto_cest,
                            CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), '-', calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu,
                            CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu_digito,
                            TRIM(CONCAT(COALESCE(produto.DESCRICAO, produto.descricao, ''), ' ', COALESCE(embalagem.DESCRICAO, embalagem.descricao, ''))) as descricao_sac
                     FROM itemcomp 
                     LEFT JOIN embalagem ON embalagem.CODPRODUTO = itemcomp.NSU
                     LEFT JOIN produto ON produto.codigo = embalagem.PRODUTO
                     LEFT JOIN tabela ON tabela.codigo = produto.fiscal
                     LEFT JOIN fornece ON fornece.CNPJ = itemcomp.fornece
                     LEFT JOIN estab ON estab.CNPJ = itemcomp.estab
                    LEFT JOIN fiscal ON fiscal.CODIGO = tabela.codigo 
                                     AND fiscal.UFORIGEM = fornece.UF 
                                     AND fiscal.UFDESTINO = estab.UF
                    LEFT JOIN fiscal fiscal_st ON fiscal_st.CODIGO = tabela.codigo
                                              AND fiscal_st.UFORIGEM = estab.UF
                                              AND fiscal_st.UFDESTINO = estab.UF
                     WHERE itemcomp.fornece = ? AND (itemcomp.numero = ? OR itemcomp.numero = CAST(? AS UNSIGNED)) AND itemcomp.estab = ?`,
                    [cnpjEmitente, numeroNF, numeroNF, cnpjDestinatario]
                );
                
                // Mapear itens do ERP por reffor (código de referência) para pareamento com XML
                // XML codigo (cProd) deve corresponder a itemcomp.reffor
                const poolPorReffor = {};
                const normalizar = (v) => String(v ?? '').trim();
                (itensRows || []).forEach((itemERP) => {
                    normalizarCamposItemcompParaFront(itemERP);
                    const reffor = itemERP.reffor ?? itemERP.REFFOR ?? '';
                    const key = normalizar(reffor);
                    if (!poolPorReffor[key]) poolPorReffor[key] = [];
                    poolPorReffor[key].push(itemERP);
                });
                
                // Parear cada produto do XML com item do ERP onde codigo (XML) = reffor (ERP)
                // Consome da pool para evitar duplicidade quando há itens repetidos
                produtos.forEach((produto) => {
                    const codigoNorm = normalizar(produto.codigo);
                    const lista = poolPorReffor[codigoNorm];
                    if (lista && lista.length > 0) {
                        produto.dadosERP = lista.shift();
                        produto.dadosERPOrigem = 'itemcomp';
                    } else {
                        produto.dadosERP = null;
                    }
                });
            } catch (erpError) {
                console.error('Erro ao buscar dados do ERP (itemcomp):', erpError);
                // Não falha a requisição se houver erro ao buscar dados do ERP
            }
        }

        // Fallback: buscar dados em tabfor quando NF ainda não está em itemcomp
        // TABFOR.FORNECE = fornecedor, TABFOR.CODFOR = cProd (código do XML), TABFOR.NSU = embalagem.CODPRODUTO
        if (cnpjEmitente) {
            const semDadosERP = produtos.filter((p) => !p.dadosERP);
            if (semDadosERP.length > 0) {
                // Incluir cProd original e sem zeros à esquerda (ex: "000001633" e "1633") para match com CODFOR
                const codigosParaTabfor = [...new Set(semDadosERP.flatMap((p) => {
                    const c = String(p.codigo ?? '').trim();
                    if (!c) return [];
                    const cSemZeros = c.replace(/^0+/, '') || '0';
                    return cSemZeros === c ? [c] : [c, cSemZeros];
                }))];
                if (codigosParaTabfor.length > 0) {
                    const placeholders = codigosParaTabfor.map(() => '?').join(', ');
                    const normalizar = (v) => String(v ?? '').trim();
                    let tabforRows = [];
                    // Vínculos: tabfor → embalagem → produto → tabela → fiscal (UFORIGEM, UFDESTINO)
                    // 1ª tentativa: fornece/estab para UFs; 2ª: UFs direto do XML (fallback quando fornece/estab não encontrados)
                    const temFiscal = (cnpjDestinatario && cnpjDestinatario.length > 0) || (ufEmitente && ufDestinatario);
                    // #region agent log
                    fetch('http://127.0.0.1:7242/ingest/81c96594-88d5-48b2-81ed-49528b70815c',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'007759'},body:JSON.stringify({sessionId:'007759',runId:'pre-fix',hypothesisId:'B5',location:'server.js:1133',message:'Decisao tentativa fiscal tabfor',data:{cnpjEmitente,cnpjDestinatario,ufEmitente,ufDestinatario,temFiscal,codigosParaTabfor},timestamp:Date.now()})}).catch(()=>{});
                    // #endregion
                    const sqlTabforFiscal = `SELECT tabfor.CODFOR, tabfor.NSU,
                                        produto.classificacao as produto_ncm,
                                        produto.classificacao as produto_classificacao,
                                        produto.ATRIB as produto_atrib,
                                        produto.CEST as produto_cest,
                                        produto.fiscal as produto_fiscal,
                                        tabela.codigo as tabela_codigo,
                                        tabela.descricao as tabela_descricao,
                                        embalagem.BARRA1 as embalagem_barra1,
                                        embalagem.BARRA2 as embalagem_barra2,
                                        embalagem.BARRA3 as embalagem_barra3,
                            embalagem.NCM as embalagem_ncm,
                            embalagem.CEST as embalagem_cest,
                            embalagem.TRIB_CBS_IBS as embalagem_trib_cbs_ibs,
                                        CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), '-', calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu,
                                        CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu_digito,
                                        TRIM(CONCAT(COALESCE(produto.DESCRICAO, produto.descricao, ''), ' ', COALESCE(embalagem.DESCRICAO, embalagem.descricao, ''))) as descricao_sac,
                                        fiscal.REDUCAO as reducaos,
                                        fiscal.ATRIB2 as fiscal_atrib2,
                                        fiscal.IMPOSTOS as fiscal_imposto,
                                        fiscal.FCP_COMPRA_VAREJO as fcp_compra_varejo,
                                        fiscal_st.IMPOSTO as fiscal_imposto_st,
                                        fiscal.FCP_VENDA_VAREJO as fcp_venda_varejo,
                                        fiscal.REDUCAO as fiscal_st_reducao
                                 FROM sac.tabfor
                                 LEFT JOIN sac.embalagem ON embalagem.CODPRODUTO = tabfor.NSU
                                 LEFT JOIN sac.produto ON produto.codigo = embalagem.PRODUTO
                                 LEFT JOIN sac.tabela ON tabela.codigo = produto.fiscal
                                 LEFT JOIN sac.fiscal ON fiscal.CODIGO = tabela.codigo AND fiscal.UFORIGEM = ? AND fiscal.UFDESTINO = ?
                                 LEFT JOIN sac.fiscal fiscal_st ON fiscal_st.CODIGO = tabela.codigo AND fiscal_st.UFORIGEM = ? AND fiscal_st.UFDESTINO = ?
                                 WHERE tabfor.FORNECE = ? AND tabfor.CODFOR IN (${placeholders})`;
                    try {
                        if (temFiscal) {
                            let rows = [];
                            try {
                                const [r1] = await pool.query(
                                    `SELECT tabfor.CODFOR, tabfor.NSU,
                                        produto.classificacao as produto_ncm,
                                        produto.classificacao as produto_classificacao,
                                        produto.ATRIB as produto_atrib,
                                        produto.CEST as produto_cest,
                                        produto.fiscal as produto_fiscal,
                                        tabela.codigo as tabela_codigo,
                                        tabela.descricao as tabela_descricao,
                                        embalagem.BARRA1 as embalagem_barra1,
                                        embalagem.BARRA2 as embalagem_barra2,
                                        embalagem.BARRA3 as embalagem_barra3,
                            embalagem.NCM as embalagem_ncm,
                            embalagem.CEST as embalagem_cest,
                            embalagem.TRIB_CBS_IBS as embalagem_trib_cbs_ibs,
                                        CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), '-', calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu,
                                        CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu_digito,
                                        TRIM(CONCAT(COALESCE(produto.DESCRICAO, produto.descricao, ''), ' ', COALESCE(embalagem.DESCRICAO, embalagem.descricao, ''))) as descricao_sac,
                                        fiscal.REDUCAO as reducaos,
                                        fiscal.ATRIB2 as fiscal_atrib2,
                                        fiscal.IMPOSTOS as fiscal_imposto,
                                        fiscal.FCP_COMPRA_VAREJO as fcp_compra_varejo,
                                        fiscal_st.IMPOSTO as fiscal_imposto_st,
                                        fiscal.FCP_VENDA_VAREJO as fcp_venda_varejo,
                                        fiscal.REDUCAO as fiscal_st_reducao
                                 FROM sac.tabfor
                                 LEFT JOIN sac.embalagem ON embalagem.CODPRODUTO = tabfor.NSU
                                 LEFT JOIN sac.produto ON produto.codigo = embalagem.PRODUTO
                                 LEFT JOIN sac.tabela ON tabela.codigo = produto.fiscal
                                 LEFT JOIN sac.fornece ON fornece.CNPJ = ?
                                 LEFT JOIN sac.estab ON estab.CNPJ = ?
                                 LEFT JOIN sac.fiscal ON fiscal.CODIGO = tabela.codigo AND fiscal.UFORIGEM = COALESCE(fornece.UF, ?) AND fiscal.UFDESTINO = COALESCE(estab.UF, ?)
                                 LEFT JOIN sac.fiscal fiscal_st ON fiscal_st.CODIGO = tabela.codigo AND fiscal_st.UFORIGEM = COALESCE(estab.UF, ?) AND fiscal_st.UFDESTINO = COALESCE(estab.UF, ?)
                                 WHERE tabfor.FORNECE = ? AND tabfor.CODFOR IN (${placeholders})`,
                                    [cnpjEmitente, cnpjDestinatario || '', ufEmitente, ufDestinatario, ufDestinatario, ufDestinatario, cnpjEmitente, ...codigosParaTabfor]
                                );
                                rows = r1 || [];
                            } catch (e1) {
                                console.warn('Query tabfor com fornece/estab falhou:', e1.message);
                                // #region agent log
                                fetch('http://127.0.0.1:7242/ingest/81c96594-88d5-48b2-81ed-49528b70815c',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'007759'},body:JSON.stringify({sessionId:'007759',runId:'pre-fix',hypothesisId:'B6',location:'server.js:1192',message:'Falha query tabfor com fornece/estab',data:{error:e1.message},timestamp:Date.now()})}).catch(()=>{});
                                // #endregion
                            }
                            if (rows.length > 0) {
                                const temDadosFiscais = rows.some((r) => (r.fiscal_imposto ?? r.FISCAL_IMPOSTO ?? 0) || (r.reducaos ?? r.REDUCAOS ?? 0) || (r.fiscal_atrib2 ?? r.FISCAL_ATRIB2 ?? ''));
                                if (!temDadosFiscais && ufEmitente && ufDestinatario) {
                                    const [r2] = await pool.query(sqlTabforFiscal, [ufEmitente, ufDestinatario, ufDestinatario, ufDestinatario, cnpjEmitente, ...codigosParaTabfor]);
                                    if (r2 && r2.length > 0 && r2.some((r) => (r.fiscal_imposto ?? r.reducaos ?? r.fiscal_atrib2))) rows = r2;
                                }
                            } else if (ufEmitente && ufDestinatario) {
                                const [r2] = await pool.query(sqlTabforFiscal, [ufEmitente, ufDestinatario, ufDestinatario, ufDestinatario, cnpjEmitente, ...codigosParaTabfor]);
                                rows = r2 || [];
                            }
                            // #region agent log
                            fetch('http://127.0.0.1:7242/ingest/81c96594-88d5-48b2-81ed-49528b70815c',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'007759'},body:JSON.stringify({sessionId:'007759',runId:'pre-fix',hypothesisId:'B7',location:'server.js:1204',message:'Resultado final bloco fiscal tabfor',data:{rowCount:rows.length,temDadosFiscais:rows.some((r)=>(r.fiscal_imposto ?? r.FISCAL_IMPOSTO ?? 0) || (r.reducaos ?? r.REDUCAOS ?? 0) || (r.fiscal_atrib2 ?? r.FISCAL_ATRIB2 ?? '')),firstRow:rows[0]?{codfor:rows[0].CODFOR,produto_fiscal:rows[0].produto_fiscal,tabela_codigo:rows[0].tabela_codigo,fiscal_imposto:rows[0].fiscal_imposto,fiscal_atrib2:rows[0].fiscal_atrib2}:null},timestamp:Date.now()})}).catch(()=>{});
                            // #endregion
                            tabforRows = rows;
                            // #region agent log
                            fetch('http://127.0.0.1:7242/ingest/81c96594-88d5-48b2-81ed-49528b70815c',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'007759'},body:JSON.stringify({sessionId:'007759',runId:'pre-fix',hypothesisId:'B1',location:'server.js:1205',message:'Resultado query tabfor com fiscal',data:{ufEmitente,ufDestinatario,rowCount:rows.length,firstRow:rows[0]?{codfor:rows[0].CODFOR,produto_fiscal:rows[0].produto_fiscal,tabela_codigo:rows[0].tabela_codigo,tabela_descricao:rows[0].tabela_descricao,fiscal_imposto:rows[0].fiscal_imposto,fiscal_atrib2:rows[0].fiscal_atrib2,reducaos:rows[0].reducaos}:null},timestamp:Date.now()})}).catch(()=>{});
                            // #endregion
                        }
                    } catch (e) {
                        console.warn('Query tabfor com fiscal falhou, tentando query básica:', e.message);
                        // #region agent log
                        fetch('http://127.0.0.1:7242/ingest/81c96594-88d5-48b2-81ed-49528b70815c',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'007759'},body:JSON.stringify({sessionId:'007759',runId:'pre-fix',hypothesisId:'B8',location:'server.js:1208',message:'Falha bloco fiscal tabfor',data:{error:e.message},timestamp:Date.now()})}).catch(()=>{});
                        // #endregion
                    }
                    if (tabforRows.length === 0) {
                        try {
                            const [rows] = await pool.query(
                                `SELECT tabfor.CODFOR, tabfor.NSU,
                                        produto.classificacao as produto_ncm,
                                        produto.classificacao as produto_classificacao,
                                        produto.ATRIB as produto_atrib,
                                        produto.CEST as produto_cest,
                                        produto.fiscal as produto_fiscal,
                                        tabela.codigo as tabela_codigo,
                                        tabela.descricao as tabela_descricao,
                                        embalagem.BARRA1 as embalagem_barra1,
                                        embalagem.BARRA2 as embalagem_barra2,
                                        embalagem.BARRA3 as embalagem_barra3,
                            embalagem.NCM as embalagem_ncm,
                            embalagem.CEST as embalagem_cest,
                            embalagem.TRIB_CBS_IBS as embalagem_trib_cbs_ibs,
                                        CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), '-', calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu,
                                        CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu_digito,
                                        TRIM(CONCAT(COALESCE(produto.DESCRICAO, produto.descricao, ''), ' ', COALESCE(embalagem.DESCRICAO, embalagem.descricao, ''))) as descricao_sac
                                 FROM sac.tabfor
                                 LEFT JOIN sac.embalagem ON embalagem.CODPRODUTO = tabfor.NSU
                                 LEFT JOIN sac.produto ON produto.codigo = embalagem.PRODUTO
                                 LEFT JOIN sac.tabela ON tabela.codigo = produto.fiscal
                                 WHERE tabfor.FORNECE = ? AND tabfor.CODFOR IN (${placeholders})`,
                                [cnpjEmitente, ...codigosParaTabfor]
                            );
                            tabforRows = rows || [];
                            // #region agent log
                            fetch('http://127.0.0.1:7242/ingest/81c96594-88d5-48b2-81ed-49528b70815c',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'007759'},body:JSON.stringify({sessionId:'007759',runId:'pre-fix',hypothesisId:'B2',location:'server.js:1231',message:'Resultado query tabfor basica',data:{rowCount:tabforRows.length,firstRow:tabforRows[0]?{codfor:tabforRows[0].CODFOR,produto_fiscal:tabforRows[0].produto_fiscal,tabela_codigo:tabforRows[0].tabela_codigo,tabela_descricao:tabforRows[0].tabela_descricao}:null},timestamp:Date.now()})}).catch(()=>{});
                            // #endregion
                        } catch (tabforError) {
                            console.error('Erro ao buscar dados do ERP (tabfor):', tabforError);
                        }
                    }
                    const mapPorCodfor = {};
                    tabforRows.forEach((row) => {
                        const codfor = normalizar(row.CODFOR ?? row.codfor ?? '');
                        if (!mapPorCodfor[codfor]) mapPorCodfor[codfor] = row;
                        // Também indexar sem zeros à esquerda (cProd "000001633" vs CODFOR "1633")
                        const codforSemZeros = codfor.replace(/^0+/, '') || '0';
                        if (codforSemZeros !== codfor && !mapPorCodfor[codforSemZeros]) mapPorCodfor[codforSemZeros] = row;
                    });
                    produtos.forEach((produto) => {
                        if (!produto.dadosERP) {
                            const codigoNorm = normalizar(produto.codigo);
                            const codigoSemZeros = codigoNorm.replace(/^0+/, '') || '0';
                            const row = mapPorCodfor[codigoNorm] || mapPorCodfor[codigoSemZeros];
                            if (row) {
                                produto.dadosERP = row;
                                produto.dadosERPOrigem = 'tabfor';
                            }
                        }
                    });
                    // #region agent log
                    fetch('http://127.0.0.1:7242/ingest/81c96594-88d5-48b2-81ed-49528b70815c',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'007759'},body:JSON.stringify({sessionId:'007759',runId:'pre-fix',hypothesisId:'B3',location:'server.js:1250',message:'Produtos pareados com tabfor',data:{produtos:produtos.slice(0,4).map((p)=>({codigo:p.codigo,dadosERPOrigem:p.dadosERPOrigem||null,produto_fiscal:p.dadosERP?.produto_fiscal||null,tabela_codigo:p.dadosERP?.tabela_codigo||null,fiscal_imposto:p.dadosERP?.fiscal_imposto||null,fiscal_atrib2:p.dadosERP?.fiscal_atrib2||null}))},timestamp:Date.now()})}).catch(()=>{});
                    // #endregion
                }
            }
        }

        // Fallback: buscar por código de barras do XML em EMBALAGEM.BARRA1, BARRA2 ou BARRA3
        const aindaSemDadosERP = produtos.filter((p) => !p.dadosERP);
        if (aindaSemDadosERP.length > 0) {
            const normalizar = (v) => String(v ?? '').trim();
            const barrasParaBuscar = [];
            const excluirBarra = (b) => {
                const s = (b || '').toUpperCase();
                return !s || s === 'SEM GTIN' || s === 'SEM_GTIN';
            };
            aindaSemDadosERP.forEach((produto) => {
                const eanCom = normalizar(produto.eanComercial || '');
                const eanTrib = normalizar(produto.eanTributavel || '');
                const ean = normalizar(produto.ean || '');
                const barras = [eanCom, eanTrib, ean].filter((b) => b && !excluirBarra(b));
                barras.forEach((b) => barrasParaBuscar.push(b));
                // GTIN-14 (começa com 1): também tentar últimos 13 dígitos para match em embalagem
                barras.filter((b) => b.length === 14 && b.startsWith('1')).forEach((b) => barrasParaBuscar.push(b.slice(1)));
            });
            const barrasUnicas = [...new Set(barrasParaBuscar)];
            if (barrasUnicas.length > 0) {
                const placeholders = barrasUnicas.map(() => '?').join(', ');
                const temFiscal = (cnpjDestinatario && cnpjDestinatario.length > 0) || (ufEmitente && ufDestinatario);
                let embRows = [];
                try {
                    if (temFiscal) {
                        let rows = [];
                        try {
                            const [r1] = await pool.query(
                                `SELECT embalagem.CODPRODUTO AS NSU,
                                    produto.classificacao as produto_ncm,
                                    produto.classificacao as produto_classificacao,
                                        produto.ATRIB as produto_atrib,
                                    produto.CEST as produto_cest,
                                    produto.fiscal as produto_fiscal,
                                    tabela.codigo as tabela_codigo,
                                    tabela.descricao as tabela_descricao,
                                    embalagem.BARRA1 as embalagem_barra1,
                                    embalagem.BARRA2 as embalagem_barra2,
                                    embalagem.BARRA3 as embalagem_barra3,
                            embalagem.NCM as embalagem_ncm,
                            embalagem.CEST as embalagem_cest,
                            embalagem.TRIB_CBS_IBS as embalagem_trib_cbs_ibs,
                                    CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), '-', calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu,
                                    CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu_digito,
                                    TRIM(CONCAT(COALESCE(produto.DESCRICAO, produto.descricao, ''), ' ', COALESCE(embalagem.DESCRICAO, embalagem.descricao, ''))) as descricao_sac,
                                    fiscal.REDUCAO as reducaos,
                                        fiscal.ATRIB2 as fiscal_atrib2,
                                    fiscal.IMPOSTOS as fiscal_imposto,
                                    fiscal.FCP_COMPRA_VAREJO as fcp_compra_varejo,
                                    fiscal_st.IMPOSTO as fiscal_imposto_st,
                                    fiscal.FCP_VENDA_VAREJO as fcp_venda_varejo,
                                    fiscal.REDUCAO as fiscal_st_reducao
                             FROM sac.embalagem
                             LEFT JOIN sac.produto ON produto.codigo = embalagem.PRODUTO
                             LEFT JOIN sac.tabela ON tabela.codigo = produto.fiscal
                             LEFT JOIN sac.fornece ON fornece.CNPJ = ?
                             LEFT JOIN sac.estab ON estab.CNPJ = ?
                             LEFT JOIN sac.fiscal ON fiscal.CODIGO = tabela.codigo AND fiscal.UFORIGEM = COALESCE(fornece.UF, ?) AND fiscal.UFDESTINO = COALESCE(estab.UF, ?)
                             LEFT JOIN sac.fiscal fiscal_st ON fiscal_st.CODIGO = tabela.codigo AND fiscal_st.UFORIGEM = COALESCE(estab.UF, ?) AND fiscal_st.UFDESTINO = COALESCE(estab.UF, ?)
                             WHERE embalagem.BARRA1 IN (${placeholders}) OR embalagem.BARRA2 IN (${placeholders}) OR embalagem.BARRA3 IN (${placeholders})
                             LIMIT 500`,
                                [cnpjEmitente, cnpjDestinatario || '', ufEmitente, ufDestinatario, ufDestinatario, ufDestinatario, ...barrasUnicas, ...barrasUnicas, ...barrasUnicas]
                            );
                            rows = r1 || [];
                        } catch (e1) {
                            console.warn('Query embalagem com fornece/estab falhou:', e1.message);
                        }
                        if (rows.length > 0) {
                            const temDadosFiscais = rows.some((r) => (r.fiscal_imposto ?? r.FISCAL_IMPOSTO ?? 0) || (r.reducaos ?? r.REDUCAOS ?? 0) || (r.fiscal_atrib2 ?? r.FISCAL_ATRIB2 ?? ''));
                            if (!temDadosFiscais && ufEmitente && ufDestinatario) {
                                const [r2] = await pool.query(
                                    `SELECT embalagem.CODPRODUTO AS NSU,
                                        produto.classificacao as produto_ncm,
                                        produto.classificacao as produto_classificacao,
                                        produto.ATRIB as produto_atrib,
                                        produto.CEST as produto_cest,
                                        produto.fiscal as produto_fiscal,
                                        embalagem.BARRA1 as embalagem_barra1,
                                        embalagem.BARRA2 as embalagem_barra2,
                                        embalagem.BARRA3 as embalagem_barra3,
                            embalagem.NCM as embalagem_ncm,
                            embalagem.CEST as embalagem_cest,
                            embalagem.TRIB_CBS_IBS as embalagem_trib_cbs_ibs,
                                        CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), '-', calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu,
                                        CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu_digito,
                                        TRIM(CONCAT(COALESCE(produto.DESCRICAO, produto.descricao, ''), ' ', COALESCE(embalagem.DESCRICAO, embalagem.descricao, ''))) as descricao_sac,
                                        fiscal.REDUCAO as reducaos,
                                        fiscal.ATRIB2 as fiscal_atrib2,
                                        fiscal.IMPOSTOS as fiscal_imposto,
                                        fiscal.FCP_COMPRA_VAREJO as fcp_compra_varejo,
                                        fiscal_st.IMPOSTO as fiscal_imposto_st,
                                        fiscal.FCP_VENDA_VAREJO as fcp_venda_varejo,
                                        fiscal.REDUCAO as fiscal_st_reducao
                                 FROM sac.embalagem
                                 LEFT JOIN sac.produto ON produto.codigo = embalagem.PRODUTO
                                 LEFT JOIN sac.tabela ON tabela.codigo = produto.fiscal
                                 LEFT JOIN sac.fiscal ON fiscal.CODIGO = tabela.codigo AND fiscal.UFORIGEM = ? AND fiscal.UFDESTINO = ?
                                 LEFT JOIN sac.fiscal fiscal_st ON fiscal_st.CODIGO = tabela.codigo AND fiscal_st.UFORIGEM = ? AND fiscal_st.UFDESTINO = ?
                                 WHERE embalagem.BARRA1 IN (${placeholders}) OR embalagem.BARRA2 IN (${placeholders}) OR embalagem.BARRA3 IN (${placeholders})
                                 LIMIT 500`,
                                    [ufEmitente, ufDestinatario, ufDestinatario, ufDestinatario, ...barrasUnicas, ...barrasUnicas, ...barrasUnicas]
                                );
                                if (r2 && r2.length > 0 && r2.some((r) => (r.fiscal_imposto ?? r.reducaos ?? r.fiscal_atrib2))) rows = r2;
                            }
                        } else if (ufEmitente && ufDestinatario) {
                            const [r2] = await pool.query(
                                `SELECT embalagem.CODPRODUTO AS NSU,
                                    produto.classificacao as produto_ncm,
                                    produto.classificacao as produto_classificacao,
                                        produto.ATRIB as produto_atrib,
                                    produto.CEST as produto_cest,
                                    produto.fiscal as produto_fiscal,
                                    tabela.codigo as tabela_codigo,
                                    tabela.descricao as tabela_descricao,
                                    embalagem.BARRA1 as embalagem_barra1,
                                    embalagem.BARRA2 as embalagem_barra2,
                                    embalagem.BARRA3 as embalagem_barra3,
                            embalagem.NCM as embalagem_ncm,
                            embalagem.CEST as embalagem_cest,
                            embalagem.TRIB_CBS_IBS as embalagem_trib_cbs_ibs,
                                    CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), '-', calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu,
                                    CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu_digito,
                                    TRIM(CONCAT(COALESCE(produto.DESCRICAO, produto.descricao, ''), ' ', COALESCE(embalagem.DESCRICAO, embalagem.descricao, ''))) as descricao_sac,
                                    fiscal.REDUCAO as reducaos,
                                        fiscal.ATRIB2 as fiscal_atrib2,
                                    fiscal.IMPOSTOS as fiscal_imposto,
                                    fiscal.FCP_COMPRA_VAREJO as fcp_compra_varejo,
                                    fiscal_st.IMPOSTO as fiscal_imposto_st,
                                    fiscal.FCP_VENDA_VAREJO as fcp_venda_varejo,
                                    fiscal.REDUCAO as fiscal_st_reducao
                             FROM sac.embalagem
                             LEFT JOIN sac.produto ON produto.codigo = embalagem.PRODUTO
                             LEFT JOIN sac.tabela ON tabela.codigo = produto.fiscal
                             LEFT JOIN sac.fiscal ON fiscal.CODIGO = tabela.codigo AND fiscal.UFORIGEM = ? AND fiscal.UFDESTINO = ?
                             LEFT JOIN sac.fiscal fiscal_st ON fiscal_st.CODIGO = tabela.codigo AND fiscal_st.UFORIGEM = ? AND fiscal_st.UFDESTINO = ?
                             WHERE embalagem.BARRA1 IN (${placeholders}) OR embalagem.BARRA2 IN (${placeholders}) OR embalagem.BARRA3 IN (${placeholders})
                             LIMIT 500`,
                                [ufEmitente, ufDestinatario, ufDestinatario, ufDestinatario, ...barrasUnicas, ...barrasUnicas, ...barrasUnicas]
                            );
                            rows = r2 || [];
                        }
                        embRows = rows;
                    }
                } catch (e) {
                    console.warn('Query embalagem com fiscal falhou, tentando query básica:', e.message);
                }
                if (embRows.length === 0) {
                    try {
                        const [rows] = await pool.query(
                            `SELECT embalagem.CODPRODUTO AS NSU,
                                    produto.classificacao as produto_ncm,
                                    produto.classificacao as produto_classificacao,
                                        produto.ATRIB as produto_atrib,
                                    produto.CEST as produto_cest,
                                    produto.fiscal as produto_fiscal,
                                    tabela.codigo as tabela_codigo,
                                    tabela.descricao as tabela_descricao,
                                    embalagem.BARRA1 as embalagem_barra1,
                                    embalagem.BARRA2 as embalagem_barra2,
                                    embalagem.BARRA3 as embalagem_barra3,
                            embalagem.NCM as embalagem_ncm,
                            embalagem.CEST as embalagem_cest,
                            embalagem.TRIB_CBS_IBS as embalagem_trib_cbs_ibs,
                                    CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), '-', calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu,
                                    CONCAT(COALESCE(embalagem.PLU, embalagem.CODPRODUTO), calculo_digito(COALESCE(embalagem.PLU, embalagem.CODPRODUTO))) as embalagem_plu_digito,
                                    TRIM(CONCAT(COALESCE(produto.DESCRICAO, produto.descricao, ''), ' ', COALESCE(embalagem.DESCRICAO, embalagem.descricao, ''))) as descricao_sac
                             FROM sac.embalagem
                             LEFT JOIN sac.produto ON produto.codigo = embalagem.PRODUTO
                             LEFT JOIN sac.tabela ON tabela.codigo = produto.fiscal
                             WHERE embalagem.BARRA1 IN (${placeholders}) OR embalagem.BARRA2 IN (${placeholders}) OR embalagem.BARRA3 IN (${placeholders})
                             LIMIT 500`,
                            [...barrasUnicas, ...barrasUnicas, ...barrasUnicas]
                        );
                        embRows = rows || [];
                    } catch (embError) {
                        console.error('Erro ao buscar dados do ERP (embalagem por barra):', embError);
                    }
                }
                const mapBarraParaRow = {};
                embRows.forEach((row) => {
                    const b1 = normalizar(row.embalagem_barra1 ?? row.EMBALAGEM_BARRA1 ?? '');
                    const b2 = normalizar(row.embalagem_barra2 ?? row.EMBALAGEM_BARRA2 ?? '');
                    const b3 = normalizar(row.embalagem_barra3 ?? row.EMBALAGEM_BARRA3 ?? '');
                    [b1, b2, b3].filter(Boolean).forEach((b) => {
                        if (!mapBarraParaRow[b]) mapBarraParaRow[b] = row;
                    });
                });
                aindaSemDadosERP.forEach((produto) => {
                    if (produto.dadosERP) return;
                    const eanCom = normalizar(produto.eanComercial || '');
                    const eanTrib = normalizar(produto.eanTributavel || '');
                    const ean = normalizar(produto.ean || '');
                    const ean13Com = (eanCom.length === 14 && eanCom.startsWith('1')) ? eanCom.slice(1) : '';
                    const ean13Trib = (eanTrib.length === 14 && eanTrib.startsWith('1')) ? eanTrib.slice(1) : '';
                    const ean13 = (ean.length === 14 && ean.startsWith('1')) ? ean.slice(1) : '';
                    const row = mapBarraParaRow[eanCom] || mapBarraParaRow[eanTrib] || mapBarraParaRow[ean]
                        || mapBarraParaRow[ean13Com] || mapBarraParaRow[ean13Trib] || mapBarraParaRow[ean13];
                    if (row) {
                        produto.dadosERP = row;
                        produto.dadosERPOrigem = 'embalagem';
                    }
                });
            }
        }

        // Calcular campos simulados para comparação quando NF não está no SAC (tabfor/embalagem)
        const enriquecerDadosERPFiscal = (produto) => {
            const origem = produto.dadosERPOrigem;
            if (origem !== 'tabfor' && origem !== 'embalagem') return;
            const erp = produto.dadosERP;
            if (!erp) return;
            const vUnTrib = parseFloat(produto.valorUnitarioTrib || produto.valorUnitario || 0);
            const qTrib = parseFloat(produto.quantidadeTrib || produto.quantidade || 0);
            const vOutro = parseFloat(produto.valorOutros || 0);
            const vIPI = parseFloat(produto.valorIPI || 0);
            const vFrete = parseFloat(produto.valorFrete || 0);
            const reducaos = parseFloat(erp.reducaos ?? erp.REDUCAOS ?? 0);
            const fiscalImposto = parseFloat(erp.fiscal_imposto ?? erp.FISCAL_IMPOSTO ?? erp.fiscal_impostos ?? erp.FISCAL_IMPOSTOS ?? 0) || 0;
            const fiscalImpostoST = parseFloat(erp.fiscal_imposto_st ?? erp.FISCAL_IMPOSTO_ST ?? 0);
            const fcpCompra = parseFloat(erp.fcp_compra_varejo ?? erp.FCP_COMPRA_VAREJO ?? 0);
            const fcpVenda = parseFloat(erp.fcp_venda_varejo ?? erp.FCP_VENDA_VAREJO ?? 0);
            const tributo = erp.fiscal_atrib2 ?? erp.FISCAL_ATRIB2 ?? erp.ATRIB2 ?? '';
            const cst = String(tributo).padStart(2, '0').slice(0, 2);
            const valorProduto = vUnTrib * qTrib;
            const adicionais = vOutro + vIPI + vFrete;
            const baseICMS = (cst === '30' || cst === '40' || cst === '60') ? 0
                : reducaos > 0 ? (valorProduto * (reducaos / 100)) + adicionais : valorProduto + adicionais;
            const valorICMS = baseICMS * (fiscalImposto / 100);
            const odaPerUnit = qTrib > 0 ? adicionais / qTrib : 0;
            const modalidadeBCST = String(produto.icmsModBCST || '').trim();
            const ehMVA = modalidadeBCST === '4' || modalidadeBCST === 4;
            const vBCST = parseFloat(produto.baseCalculoICMSST || 0);
            const pMVAST = parseFloat(produto.percentualMVA || 0);
            const reducaoST = parseFloat(erp.fiscal_st_reducao ?? erp.FISCAL_ST_REDUCAO ?? 0);
            let baseICMSST = ehMVA ? valorProduto * (1 + pMVAST / 100) : vBCST;
            if (cst === '70' && reducaoST > 0) baseICMSST = baseICMSST * (reducaoST / 100);
            const valorICMSST = ehMVA
                ? (baseICMSST * (fiscalImpostoST / 100)) - valorICMS
                : (vBCST * (fiscalImpostoST / 100)) - valorICMS;
            const valorFCP = baseICMS * (fcpCompra / 100);
            const valorFCPST = baseICMSST * (fcpVenda / 100);
            const tabelaCodigo = erp.tabela_codigo ?? erp.TABELA_CODIGO ?? erp.produto_fiscal ?? erp.PRODUTO_FISCAL ?? '';
            const tabelaDescricao = (erp.tabela_descricao ?? erp.TABELA_DESCRICAO ?? '').toString().trim();
            const embNcmFig = (erp.embalagem_ncm ?? erp.EMBALAGEM_NCM ?? '').toString().trim();
            const prodNcmFig = (erp.produto_classificacao ?? erp.PRODUTO_CLASSIFICACAO ?? erp.produto_ncm ?? erp.PRODUTO_NCM ?? '').toString().trim();
            const produtoNcm = embNcmFig || prodNcmFig;
            const partesFigura = [];
            if (tabelaCodigo && (tabelaDescricao || produtoNcm)) partesFigura.push(`${tabelaCodigo} - ${tabelaDescricao || produtoNcm}`);
            else if (tabelaCodigo) partesFigura.push(tabelaCodigo);
            else if (tabelaDescricao || produtoNcm) partesFigura.push(tabelaDescricao || produtoNcm);
            if (reducaos > 0) partesFigura.push(`RED ${reducaos.toFixed(2)}`);
            if (fiscalImposto > 0) partesFigura.push(`ALIQ: ${fiscalImposto}`);
            const figuraFiscal = partesFigura.length > 0 ? partesFigura.join(' ') : '';
            Object.assign(erp, {
                tributo, TRIBUTO: tributo, reffor: produto.codigo, REFFOR: produto.codigo,
                valor: vUnTrib, VALOR: vUnTrib, qtd: qTrib, QTD: qTrib, quantidade: qTrib, QUANTIDADE: qTrib,
                fator: 1, FATOR: 1,
                oda: odaPerUnit, ODA: odaPerUnit, reducao: reducaos > 0 ? reducaos : 0, REDUCAO: reducaos > 0 ? reducaos : 0,
                reducao_saida: reducaoST, REDUCAO_SAIDA: reducaoST,
                aliquota: fiscalImposto, ALIQUOTA: fiscalImposto,
                figura_fiscal: figuraFiscal, FIGURA_FISCAL: figuraFiscal,
                Pauta: vBCST, pauta: vBCST, imposto: Math.max(0, valorICMSST), IMPOSTO: Math.max(0, valorICMSST),
                FCP_aliquota: fcpCompra, FCP_ALIQUOTA: fcpCompra, fcp_valor: valorFCP, FCP_VALOR: valorFCP,
                fcpst_aliquota: fcpVenda, FCPST_ALIQUOTA: fcpVenda, fcpst_valor: valorFCPST, FCPST_VALOR: valorFCPST,
                ipi_valor: vIPI, IPI_VALOR: vIPI
            });
        };
        produtos.forEach(enriquecerDadosERPFiscal);
        // #region agent log
        fetch('http://127.0.0.1:7242/ingest/81c96594-88d5-48b2-81ed-49528b70815c',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'007759'},body:JSON.stringify({sessionId:'007759',runId:'pre-fix',hypothesisId:'B4',location:'server.js:1497',message:'Produtos apos enriquecimento fiscal',data:{produtos:produtos.filter((p)=>p.dadosERPOrigem==='tabfor'||p.dadosERPOrigem==='embalagem').slice(0,4).map((p)=>({codigo:p.codigo,origem:p.dadosERPOrigem,produto_fiscal:p.dadosERP?.produto_fiscal||null,tabela_codigo:p.dadosERP?.tabela_codigo||null,figura_fiscal:p.dadosERP?.figura_fiscal||null,aliquota:p.dadosERP?.aliquota??null,tributo:p.dadosERP?.tributo??null,fiscal_imposto:p.dadosERP?.fiscal_imposto??null,fiscal_atrib2:p.dadosERP?.fiscal_atrib2??null}))},timestamp:Date.now()})}).catch(()=>{});
        // #endregion

        // Figura Fiscal para itemcomp (NF lançada) - mesmo formato que tabfor/embalagem
        produtos.filter((p) => p.dadosERPOrigem === 'itemcomp' && p.dadosERP).forEach((produto) => {
            const erp = produto.dadosERP;
            const tabelaCodigo = erp.tabela_codigo ?? erp.TABELA_CODIGO ?? '';
            const tabelaDescricao = (erp.tabela_descricao ?? erp.TABELA_DESCRICAO ?? '').toString().trim();
            const embNcmFig = (erp.embalagem_ncm ?? erp.EMBALAGEM_NCM ?? '').toString().trim();
            const prodNcmFig = (erp.produto_classificacao ?? erp.PRODUTO_CLASSIFICACAO ?? erp.produto_ncm ?? erp.produto_NCM ?? '').toString().trim();
            const produtoNcm = embNcmFig || prodNcmFig;
            const reducao = parseFloat(erp.reducao ?? erp.REDUCAO ?? 0);
            const aliquota = parseFloat(erp.aliquota ?? erp.ALIQUOTA ?? erp.fiscal_imposto ?? erp.FISCAL_IMPOSTO ?? 0) || 0;
            const partesFigura = [];
            if (tabelaCodigo && (tabelaDescricao || produtoNcm)) partesFigura.push(`${tabelaCodigo} - ${tabelaDescricao || produtoNcm}`);
            else if (tabelaCodigo) partesFigura.push(tabelaCodigo);
            else if (tabelaDescricao || produtoNcm) partesFigura.push(tabelaDescricao || produtoNcm);
            if (reducao > 0) partesFigura.push(`RED ${reducao.toFixed(2)}`);
            if (aliquota > 0) partesFigura.push(`ALIQ: ${aliquota}`);
            const figuraFiscal = partesFigura.length > 0 ? partesFigura.join(' ') : '';
            if (figuraFiscal) Object.assign(erp, { figura_fiscal: figuraFiscal, FIGURA_FISCAL: figuraFiscal });
        });

        // Código de benefício fiscal (cBenef XML ↔ beneficio_produto.COD_BENEFICIO)
        // Join: itemcomp.NSU → embalagem.CODPRODUTO → produto.CODIGO → produto.GRUPO = beneficio_produto.GRUPO
        // Filtro: beneficio_produto.UF = UF do destinatário
        try {
            if (ufDestinatario) {
                const nsuSet = new Set();
                produtos.forEach((p) => {
                    const erp = p.dadosERP;
                    if (!erp) return;
                    const nsu = erp.NSU ?? erp.nsu ?? erp.CODPRODUTO ?? erp.codproduto;
                    if (nsu != null && String(nsu).trim() !== '') nsuSet.add(String(nsu).trim());
                });
                if (nsuSet.size > 0) {
                    const nsus = [...nsuSet];
                    const placeholders = nsus.map(() => '?').join(',');
                    const [benefRows] = await pool.query(
                        `SELECT e.CODPRODUTO AS nsu,
                                TRIM(bp.COD_BENEFICIO) AS cod_beneficio
                         FROM embalagem e
                         INNER JOIN produto p ON p.codigo = e.PRODUTO
                         INNER JOIN beneficio_produto bp
                                 ON bp.GRUPO = p.GRUPO
                                AND UPPER(TRIM(bp.UF)) = ?
                         WHERE e.CODPRODUTO IN (${placeholders})
                           AND TRIM(COALESCE(bp.COD_BENEFICIO, '')) <> ''`,
                        [ufDestinatario, ...nsus]
                    );
                    const mapNsuToBenefs = {};
                    (benefRows || []).forEach((row) => {
                        const nsu = String(row.nsu ?? row.NSU ?? '').trim();
                        const cod = String(row.cod_beneficio ?? row.COD_BENEFICIO ?? '').trim();
                        if (!nsu || !cod) return;
                        if (!mapNsuToBenefs[nsu]) mapNsuToBenefs[nsu] = [];
                        if (!mapNsuToBenefs[nsu].includes(cod)) mapNsuToBenefs[nsu].push(cod);
                    });
                    produtos.forEach((p) => {
                        const erp = p.dadosERP;
                        if (!erp) return;
                        const nsu = String(erp.NSU ?? erp.nsu ?? erp.CODPRODUTO ?? erp.codproduto ?? '').trim();
                        const lista = nsu ? (mapNsuToBenefs[nsu] || []) : [];
                        const texto = lista.length === 0 ? '' : lista.join(', ');
                        Object.assign(erp, {
                            cod_beneficios: lista,
                            COD_BENEFICIOS: lista,
                            cod_beneficio: texto,
                            COD_BENEFICIO: texto
                        });
                    });
                }
            }
        } catch (benefError) {
            console.error('Erro ao buscar beneficio_produto:', benefError);
        }

        // Debug: log quando figura fiscal está vazia (tabfor/embalagem)
        if (process.env.DEBUG_FISCAL === '1') {
            produtos.filter((p) => (p.dadosERPOrigem === 'tabfor' || p.dadosERPOrigem === 'embalagem') && p.dadosERP).forEach((p, i) => {
                const erp = p.dadosERP;
                const temFiscal = (erp.fiscal_imposto ?? erp.FISCAL_IMPOSTO ?? 0) || (erp.reducaos ?? erp.REDUCAOS ?? 0) || (erp.fiscal_atrib2 ?? erp.FISCAL_ATRIB2 ?? '');
                if (!temFiscal && i < 3) {
                    console.log(`[DEBUG_FISCAL] Produto ${p.codigo} (${p.dadosERPOrigem}): fiscal_imposto=${erp.fiscal_imposto ?? erp.FISCAL_IMPOSTO}, reducaos=${erp.reducaos ?? erp.REDUCAOS}, atrib2=${erp.fiscal_atrib2 ?? erp.FISCAL_ATRIB2}, produto_fiscal=${erp.produto_fiscal}, tabela_codigo=${erp.tabela_codigo}`);
                }
            });
        }

        // Garantir que produtos sem pareamento tenham dadosERP = null e marcar "Cadastro não encontrado"
        produtos.forEach((produto) => {
            if (produto.dadosERP === undefined) produto.dadosERP = null;
            if (!produto.dadosERP) produto.cadastroNaoEncontrado = true;
        });

        // Buscar tolerâncias com prioridade
        let tolerancia = null;
        if (cnpjEmitente && cnpjDestinatario) {
            try {
                // Buscar todas as tolerâncias aplicáveis e ordenar por prioridade
                const [tolerancias] = await pool.query(`
                    SELECT *,
                        CASE 
                            WHEN CNPJ = ? AND FORNECEDOR = ? THEN 1
                            WHEN CNPJ = ? AND (FORNECEDOR = '' OR FORNECEDOR IS NULL) THEN 2
                            WHEN (CNPJ = '' OR CNPJ IS NULL) AND FORNECEDOR = ? THEN 3
                            WHEN (CNPJ = '' OR CNPJ IS NULL) AND (FORNECEDOR = '' OR FORNECEDOR IS NULL) THEN 4
                            ELSE 5
                        END AS prioridade
                    FROM tolera
                    WHERE 
                        (CNPJ = ? AND FORNECEDOR = ?) OR
                        (CNPJ = ? AND (FORNECEDOR = '' OR FORNECEDOR IS NULL)) OR
                        ((CNPJ = '' OR CNPJ IS NULL) AND FORNECEDOR = ?) OR
                        ((CNPJ = '' OR CNPJ IS NULL) AND (FORNECEDOR = '' OR FORNECEDOR IS NULL))
                    ORDER BY prioridade ASC
                    LIMIT 1
                `, [
                    cnpjDestinatario, cnpjEmitente,  // Prioridade 1
                    cnpjDestinatario,                // Prioridade 2
                    cnpjEmitente,                    // Prioridade 3
                    cnpjDestinatario, cnpjEmitente,  // WHERE condição 1
                    cnpjDestinatario,                // WHERE condição 2
                    cnpjEmitente                     // WHERE condição 3
                ]);
                
                if (tolerancias && tolerancias.length > 0) {
                    tolerancia = {
                        // Tolerâncias para ICMS/ICMS-ST/FCP/FCP-ST (e bases)
                        impMais: parseFloat(tolerancias[0].IMP2MA) || 0,
                        impMenos: parseFloat(tolerancias[0].IMP2ME) || 0,
                        // Tolerâncias para IPI
                        ipiMais: parseFloat(tolerancias[0].IPI2MA) || 0,
                        ipiMenos: parseFloat(tolerancias[0].IPI2ME) || 0,
                        // Informações adicionais da tolerância
                        prioridade: tolerancias[0].prioridade,
                        cnpj: tolerancias[0].CNPJ || '',
                        fornecedor: tolerancias[0].FORNECEDOR || ''
                    };
                    console.log('[DEBUG] Tolerância encontrada:', tolerancia);
                }
            } catch (toleranciaError) {
                console.error('Erro ao buscar tolerâncias:', toleranciaError);
            }
        }

        // Tentar obter CFOP e STATUS da compra (caso esteja no registro de compra em vez de item)
        let compraCFOP = null;
        let compraStatus = null;
        try {
            const [compRows] = await pool.query(
                'SELECT CFOP, STATUS FROM compra WHERE CHAVE_NFE = ? LIMIT 1',
                [chave]
            );
            if (compRows && compRows[0]) {
                compraCFOP = compRows[0].CFOP ? String(compRows[0].CFOP).trim() : null;
                compraStatus = compRows[0].STATUS !== null && compRows[0].STATUS !== undefined
                    ? String(compRows[0].STATUS).trim() : null;
            }
        } catch (compErr) {
            console.error('Erro ao buscar CFOP/STATUS da compra:', compErr);
            compraCFOP = null;
            compraStatus = null;
        }

        const sefazHistorico = await buscarConsultasSefaz(chave);
        const dadosNfe = {
            chave: chave,
            numero: ide.nNF || '',
            serie: ide.serie || '',
            dataEmissao: ide.dhEmi || ide.dEmi || '',
            tipoOperacao: ide.tpNF || '',
            modelo: ide.mod || '',
            finalidade: ide.finNFe || '',
            naturezaOperacao: ide.natOp || '',
            emitente: {
                cnpj: emit.CNPJ || emit.CPF || '',
                nome: emit.xNome || '',
                fantasia: emit.xFant || '',
                endereco: {
                    logradouro: emit.enderEmit?.xLgr || '',
                    numero: emit.enderEmit?.nro || '',
                    complemento: emit.enderEmit?.xCpl || '',
                    bairro: emit.enderEmit?.xBairro || '',
                    municipio: emit.enderEmit?.xMun || '',
                    uf: emit.enderEmit?.UF || '',
                    cep: emit.enderEmit?.CEP || '',
                    telefone: emit.enderEmit?.fone || ''
                },
                ie: emit.IE || '',
                crt: emit.CRT || ''
            },
            destinatario: {
                cnpj: dest.CNPJ || dest.CPF || '',
                nome: dest.xNome || '',
                endereco: {
                    logradouro: dest.enderDest?.xLgr || '',
                    numero: dest.enderDest?.nro || '',
                    complemento: dest.enderDest?.xCpl || '',
                    bairro: dest.enderDest?.xBairro || '',
                    municipio: dest.enderDest?.xMun || '',
                    uf: dest.enderDest?.UF || '',
                    cep: dest.enderDest?.CEP || '',
                    telefone: dest.enderDest?.fone || ''
                },
                ie: dest.IE || ''
            },
            totais: {
                baseCalculoICMS: parseFloat(total.vBC || 0),
                valorICMS: parseFloat(total.vICMS || 0),
                baseCalculoICMSST: parseFloat(total.vBCST || 0),
                valorICMSST: parseFloat(total.vST || 0),
                valorTotalProdutos: parseFloat(total.vProd || 0),
                valorFrete: parseFloat(total.vFrete || 0),
                valorSeguro: parseFloat(total.vSeg || 0),
                valorDesconto: parseFloat(total.vDesc || 0),
                valorII: parseFloat(total.vII || 0),
                valorIPI: parseFloat(total.vIPI || 0),
                valorPIS: parseFloat(total.vPIS || 0),
                valorCOFINS: parseFloat(total.vCOFINS || 0),
                valorOutros: parseFloat(total.vOutro || 0),
                valorNF: parseFloat(total.vNF || 0)
            },
            tolerancia: tolerancia,
            produtos: produtos,
            compraCFOP: compraCFOP,
            compraStatus: compraStatus,
            estab: estabNfe,
            sitnfe,
            sefazConsulta: sefazHistorico[0] || null,
            sefazHistorico
        };

        res.json(dadosNfe);
    } catch (error) {
        console.error('Erro ao processar XML:', error);
        return res.status(500).json({ error: 'Falha ao processar XML da NF-e.' });
    }
});

// Rota para aplicar correção pontual de CST (Aplicar CST 60) em itemcomp
app.post('/itemcomp/aplicar-cst-60', async (req, res) => {
    try {
        const { nsu, fornece, numero, estab, item } = req.body || {};
        // Validar dados mínimos
        if (!nsu && !(fornece && numero && estab && item)) {
            return res.status(400).json({ error: 'Parâmetros insuficientes. Informe nsu ou (fornece, numero, estab, item).' });
        }

        const pautaValor = 0.00;
        const aliquotaValor = 0.00;
        const tributoValor = 60;

        let updateSql;
        let params = [];

        if (nsu) {
            updateSql = `UPDATE itemcomp SET PAUTA = ?, ALIQUOTA = ?, TRIBUTO = ? WHERE NSU = ? LIMIT 1`;
            params = [pautaValor, aliquotaValor, tributoValor, nsu];
        } else {
            // Atualizar com base em fornecedor, número, estabelecimento e item
            updateSql = `UPDATE itemcomp SET PAUTA = ?, ALIQUOTA = ?, TRIBUTO = ? WHERE fornece = ? AND (numero = ? OR numero = CAST(? AS UNSIGNED)) AND estab = ? AND (item = ? OR ITEM = ? OR nItem = ? OR NITEM = ? OR itemcomp = ? OR ITEMCOMP = ?) LIMIT 1`;
            params = [pautaValor, aliquotaValor, tributoValor, String(fornece || ''), String(numero || ''), String(numero || ''), String(estab || ''), String(item || ''), String(item || ''), String(item || ''), String(item || ''), String(item || ''), String(item || '')];
        }

        const [result] = await pool.query(updateSql, params);
        return res.json({ affectedRows: result.affectedRows || 0 });
    } catch (error) {
        console.error('Erro ao aplicar CST 60 em itemcomp:', error);
        return res.status(500).json({ error: 'Falha ao aplicar alteração em itemcomp.' });
    }
});
/**
 * Atualização em massa: aplica os mesmos valores em múltiplos registros de itemcomp.
 * Recebe payload: { chave, items: [ { fornece, numero, estab, item } ] }
 * Usa chave composta para limitar à NF selecionada. Não permite NF Recebida (STATUS = 4).
 */
app.post('/itemcomp/aplicar-cst-60-massa', async (req, res) => {
    const { chave, items } = req.body || {};
    const itemsArr = Array.isArray(items) ? items : null;
    if (!itemsArr || itemsArr.length === 0) {
        return res.status(400).json({ error: 'Nenhum item informado.' });
    }

    if (chave && /^\d{44}$/.test(chave)) {
        const [compRows] = await pool.query(
            'SELECT STATUS FROM compra WHERE CHAVE_NFE = ? LIMIT 1',
            [chave]
        );
        const status = compRows?.[0]?.STATUS;
        const statusNum = status !== null && status !== undefined ? parseInt(String(status), 10) : NaN;
        if (statusNum === 4) {
            return res.status(400).json({ error: 'Não é possível aplicar CST 60 em massa em notas com status "NF Recebida".' });
        }
    }

    const pautaValor = 0.00;
    const aliquotaValor = 0.00;
    const tributoValor = 60;
    const lucroValor = 0.00;
    const impostoValor = 0.00;
    const icmsValor = 0.00;
    const substitantValor = 0.00;

    let totalAffected = 0;
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();

        for (const it of itemsArr) {
            if (!it.fornece || !it.numero || it.estab === undefined || it.estab === null || it.item === undefined || it.item === null) {
                continue;
            }
            const updateSql = `UPDATE itemcomp SET PAUTA = ?, ALIQUOTA = ?, TRIBUTO = ?, LUCRO = ?, IMPOSTO = ?, ICMS = ?, SUBSTITANT = ? WHERE fornece = ? AND (numero = ? OR numero = CAST(? AS UNSIGNED)) AND estab = ? AND item = ?`;
            const params = [pautaValor, aliquotaValor, tributoValor, lucroValor, impostoValor, icmsValor, substitantValor, String(it.fornece), String(it.numero), String(it.numero), String(it.estab), String(it.item)];
            const [result] = await connection.query(updateSql, params);
            totalAffected += result?.affectedRows || 0;
        }

        await connection.commit();
        return res.json({ affectedRows: totalAffected });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error('Erro ao aplicar CST 60 em massa:', error);
        return res.status(500).json({ error: 'Falha ao aplicar alteração em massa.' });
    } finally {
        connection.release();
    }
});

/**
 * Atualização em massa: Simples Nacional (CSOSN no XML) em itemcomp.
 * Recebe payload: { chave, items: [ { fornece, numero, estab, item, comST?, lucro? } ] }
 * - comST true (CSOSN 201/202/203): TRIBUTO=30, LUCRO=MVA do XML (pMVAST), ALIQUOTA=0, demais zeros como na regra 41.
 * - comST false: TRIBUTO=41, LUCRO=0, ALIQUOTA=0 (regra anterior).
 * Usa chave composta para limitar à NF selecionada. Não permite NF Recebida (STATUS = 4).
 */
app.post('/itemcomp/aplicar-cst-41-massa', async (req, res) => {
    const { chave, items } = req.body || {};
    const itemsArr = Array.isArray(items) ? items : null;
    if (!itemsArr || itemsArr.length === 0) {
        return res.status(400).json({ error: 'Nenhum item informado.' });
    }

    if (chave && /^\d{44}$/.test(chave)) {
        const [compRows] = await pool.query(
            'SELECT STATUS FROM compra WHERE CHAVE_NFE = ? LIMIT 1',
            [chave]
        );
        const status = compRows?.[0]?.STATUS;
        const statusNum = status !== null && status !== undefined ? parseInt(String(status), 10) : NaN;
        if (statusNum === 4) {
            return res.status(400).json({ error: 'Não é possível aplicar CST 41 em massa em notas com status "NF Recebida".' });
        }
    }

    const pautaValor = 0.00;
    const aliquotaValor = 0.00;
    const impostoValor = 0.00;
    const icmsValor = 0.00;
    const substitantValor = 0.00;

    let totalAffected = 0;
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();

        for (const it of itemsArr) {
            if (!it.fornece || !it.numero || it.estab === undefined || it.estab === null || it.item === undefined || it.item === null) {
                continue;
            }
            const comST = it.comST === true || it.comST === 1 || it.comST === '1';
            const tributoValor = comST ? 30 : 41;
            let lucroValor = 0.00;
            if (comST) {
                const rawLucro = it.lucro !== undefined && it.lucro !== null ? it.lucro : it.pMVAST;
                const n = parseFloat(String(rawLucro).replace(',', '.'));
                lucroValor = Number.isFinite(n) ? n : 0;
            }
            const updateSql = `UPDATE itemcomp SET PAUTA = ?, ALIQUOTA = ?, TRIBUTO = ?, LUCRO = ?, IMPOSTO = ?, ICMS = ?, SUBSTITANT = ? WHERE fornece = ? AND (numero = ? OR numero = CAST(? AS UNSIGNED)) AND estab = ? AND item = ?`;
            const params = [pautaValor, aliquotaValor, tributoValor, lucroValor, impostoValor, icmsValor, substitantValor, String(it.fornece), String(it.numero), String(it.numero), String(it.estab), String(it.item)];
            const [result] = await connection.query(updateSql, params);
            totalAffected += result?.affectedRows || 0;
        }

        await connection.commit();
        return res.json({ affectedRows: totalAffected });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error('Erro ao aplicar CST 41 em massa:', error);
        return res.status(500).json({ error: 'Falha ao aplicar alteração em massa.' });
    } finally {
        connection.release();
    }
});

/**
 * Atualização em massa: aplica CST 20 do XML em itemcomp.
 * Recebe payload: { chave, items: [ { fornece, numero, estab, item, tributo, aliquota, reducao } ] }
 * Usa chave composta para limitar à NF selecionada. Não permite NF Recebida (STATUS = 4).
 */
app.post('/itemcomp/aplicar-cst-20-massa', async (req, res) => {
    const { chave, items } = req.body || {};
    const itemsArr = Array.isArray(items) ? items : null;
    if (!itemsArr || itemsArr.length === 0) {
        return res.status(400).json({ error: 'Nenhum item informado.' });
    }

    if (chave && /^\d{44}$/.test(chave)) {
        const [compRows] = await pool.query(
            'SELECT STATUS FROM compra WHERE CHAVE_NFE = ? LIMIT 1',
            [chave]
        );
        const status = compRows?.[0]?.STATUS;
        const statusNum = status !== null && status !== undefined ? parseInt(String(status), 10) : NaN;
        if (statusNum === 4) {
            return res.status(400).json({ error: 'Não é possível aplicar CST 20 em massa em notas com status "NF Recebida".' });
        }
    }

    let totalAffected = 0;
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();

        for (const it of itemsArr) {
            if (!it.fornece || !it.numero || it.estab === undefined || it.estab === null || it.item === undefined || it.item === null) {
                continue;
            }
            const tributoValor = parseInt(String(it.tributo ?? 20), 10) || 20;
            const aliquotaValor = parseFloat(it.aliquota ?? 0) || 0;
            const reducaoValor = parseFloat(it.reducao ?? 0) || 0;

            const updateSql = `UPDATE itemcomp SET ALIQUOTA = ?, TRIBUTO = ?, REDUCAO = ? WHERE fornece = ? AND (numero = ? OR numero = CAST(? AS UNSIGNED)) AND estab = ? AND item = ?`;
            const params = [aliquotaValor, tributoValor, reducaoValor, String(it.fornece), String(it.numero), String(it.numero), String(it.estab), String(it.item)];
            const [result] = await connection.query(updateSql, params);
            totalAffected += result?.affectedRows || 0;
        }

        await connection.commit();
        return res.json({ affectedRows: totalAffected });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error('Erro ao aplicar CST 20 em massa:', error);
        return res.status(500).json({ error: 'Falha ao aplicar CST 20 em massa.' });
    } finally {
        connection.release();
    }
});

/**
 * Atualização em massa: zera PAUTA e LUCRO em itemcomp para itens com CST 10/70 e Base ST + Valor ICMS ST zerados no XML.
 * Recebe payload: { chave, items: [ { fornece, numero, estab, item } ] }
 * Usa chave composta (fornece, numero, estab, item) para limitar à NF atual — nunca NSU sozinho.
 * Não permite update em notas com status "NF Recebida" (STATUS = 4).
 */
app.post('/itemcomp/aplicar-st-zerado-massa', async (req, res) => {
    const { chave, items } = req.body || {};
    const itemsArr = Array.isArray(items) ? items : null;
    if (!itemsArr || itemsArr.length === 0) {
        return res.status(400).json({ error: 'Nenhum item informado.' });
    }

    if (chave && /^\d{44}$/.test(chave)) {
        const [compRows] = await pool.query(
            'SELECT STATUS FROM compra WHERE CHAVE_NFE = ? LIMIT 1',
            [chave]
        );
        const status = compRows?.[0]?.STATUS;
        const statusNum = status !== null && status !== undefined ? parseInt(String(status), 10) : NaN;
        if (statusNum === 4) {
            return res.status(400).json({ error: 'Não é possível aplicar em notas com status "NF Recebida".' });
        }
    }

    let totalAffected = 0;
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();

        for (const it of itemsArr) {
            if (!it.fornece || !it.numero || it.estab === undefined || it.estab === null || it.item === undefined || it.item === null) {
                continue;
            }
            const updateSql = `UPDATE itemcomp SET PAUTA = 0, LUCRO = 0 WHERE fornece = ? AND (numero = ? OR numero = CAST(? AS UNSIGNED)) AND estab = ? AND item = ?`;
            const params = [String(it.fornece), String(it.numero), String(it.numero), String(it.estab), String(it.item)];
            const [result] = await connection.query(updateSql, params);
            totalAffected += result?.affectedRows || 0;
        }

        await connection.commit();
        return res.json({ affectedRows: totalAffected });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error('Erro ao aplicar ST zerado em massa:', error);
        const msg = error && error.message ? error.message : 'Erro desconhecido';
        return res.status(500).json({
            error: 'Falha ao aplicar PAUTA/LUCRO zerados em massa.',
            detalhe: msg
        });
    } finally {
        connection.release();
    }
});

/**
 * Atualização em massa: XML com modalidade BC ST = Pauta (modBCST=5) e SAC com MVA (LUCRO).
 * Zera LUCRO e grava a pauta do XML em itemcomp.PAUTA.
 * Recebe payload: { chave, items: [ { fornece, numero, estab, item, pauta } ] }
 * Usa chave composta para limitar à NF selecionada. Não permite NF Recebida (STATUS = 4).
 */
app.post('/itemcomp/aplicar-pauta-xml-massa', async (req, res) => {
    const { chave, items } = req.body || {};
    const itemsArr = Array.isArray(items) ? items : null;
    if (!itemsArr || itemsArr.length === 0) {
        return res.status(400).json({ error: 'Nenhum item informado.' });
    }

    if (chave && /^\d{44}$/.test(chave)) {
        const [compRows] = await pool.query(
            'SELECT STATUS FROM compra WHERE CHAVE_NFE = ? LIMIT 1',
            [chave]
        );
        const status = compRows?.[0]?.STATUS;
        const statusNum = status !== null && status !== undefined ? parseInt(String(status), 10) : NaN;
        if (statusNum === 4) {
            return res.status(400).json({ error: 'Não é possível aplicar pauta do XML em notas com status "NF Recebida".' });
        }
    }

    let totalAffected = 0;
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();

        for (const it of itemsArr) {
            if (!it.fornece || !it.numero || it.estab === undefined || it.estab === null || it.item === undefined || it.item === null) {
                continue;
            }
            const pautaValor = parseFloat(it.pauta);
            if (!Number.isFinite(pautaValor) || pautaValor < 0) continue;

            const updateSql = `UPDATE itemcomp SET LUCRO = 0, PAUTA = ? WHERE fornece = ? AND (numero = ? OR numero = CAST(? AS UNSIGNED)) AND estab = ? AND item = ?`;
            const params = [
                Number(pautaValor.toFixed(4)),
                String(it.fornece),
                String(it.numero),
                String(it.numero),
                String(it.estab),
                String(it.item)
            ];
            const [result] = await connection.query(updateSql, params);
            totalAffected += result?.affectedRows || 0;
        }

        await connection.commit();
        return res.json({ affectedRows: totalAffected });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error('Erro ao aplicar pauta XML em massa:', error);
        const msg = error && error.message ? error.message : 'Erro desconhecido';
        return res.status(500).json({
            error: 'Falha ao aplicar pauta do XML em massa.',
            detalhe: msg
        });
    } finally {
        connection.release();
    }
});

/**
 * Atualização em massa: aplica valor de Frete+Outros do XML em itemcomp.ODA.
 * ODA = (valorFrete + valorOutros) / qtd para cada item.
 * Recebe payload: { chave, items: [ { fornece, numero, estab, item, oda } ] }
 * Usa chave composta para limitar à NF selecionada. Não permite NF Recebida (STATUS = 4).
 */
app.post('/itemcomp/aplicar-oda-frete', async (req, res) => {
    const { chave, items } = req.body || {};
    const itemsArr = Array.isArray(items) ? items : null;
    if (!itemsArr || itemsArr.length === 0) {
        return res.status(400).json({ error: 'Nenhum item informado.' });
    }

    if (chave && /^\d{44}$/.test(chave)) {
        const [compRows] = await pool.query(
            'SELECT STATUS FROM compra WHERE CHAVE_NFE = ? LIMIT 1',
            [chave]
        );
        const status = compRows?.[0]?.STATUS;
        const statusNum = status !== null && status !== undefined ? parseInt(String(status), 10) : NaN;
        if (statusNum === 4) {
            return res.status(400).json({ error: 'Não é possível aplicar frete em ODA em notas com status "NF Recebida".' });
        }
    }

    let totalAffected = 0;
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();

        for (const it of itemsArr) {
            if (!it.fornece || !it.numero || it.estab === undefined || it.estab === null || it.item === undefined || it.item === null) {
                continue;
            }
            const odaValor = parseFloat(it.oda);
            if (isNaN(odaValor) || odaValor < 0) continue;

            const updateSql = `UPDATE itemcomp SET ODA = ? WHERE fornece = ? AND (numero = ? OR numero = CAST(? AS UNSIGNED)) AND estab = ? AND item = ?`;
            const params = [odaValor.toFixed(4), String(it.fornece), String(it.numero), String(it.numero), String(it.estab), String(it.item)];
            const [result] = await connection.query(updateSql, params);
            totalAffected += result?.affectedRows || 0;
        }

        await connection.commit();
        return res.json({ affectedRows: totalAffected });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error('Erro ao aplicar ODA/Frete em massa:', error);
        return res.status(500).json({ error: 'Falha ao aplicar ODA em massa.' });
    } finally {
        connection.release();
    }
});

/** Lê PK e campos comuns de uma linha itemcomp (mysql2 varia maiúsculas). */
function campoItemcompRow(row, ...candidatos) {
    if (!row || typeof row !== 'object') return undefined;
    const keys = Object.keys(row);
    for (const c of candidatos) {
        const k = keys.find((x) => x.toLowerCase() === String(c).toLowerCase());
        if (k !== undefined && row[k] !== undefined && row[k] !== null && row[k] !== '') return row[k];
        if (k !== undefined && (row[k] === 0 || row[k] === 0n)) return row[k];
    }
    return undefined;
}

/**
 * Grava/atualiza itemcomp_dev_ref — uma linha por registro em itemcomp da NF.
 * body: { chave, fornece, numero, estab, linhas?: [{ registro, itemDfe }] }
 * ITEMCOMP (PK dev_ref) = itemcomp.REGISTRO; NOTA = itemcomp.nota; ITEM_DFE = XML ou itemcomp.item.
 */
app.post('/itemcomp/sincronizar-dev-ref', async (req, res) => {
    const { chave, fornece, numero, estab, linhas } = req.body || {};
    const chaveLimpa = String(chave || '').replace(/\D/g, '');
    const forneceLimpo = String(fornece || '').replace(/\D/g, '').padStart(14, '0');
    const estabLimpo = String(estab || '').replace(/\D/g, '').padStart(14, '0');
    const numeroStr = numero !== undefined && numero !== null ? String(numero).trim() : '';

    if (chaveLimpa.length !== 44) {
        return res.status(400).json({ error: 'Chave NF-e inválida (44 dígitos).' });
    }
    if (!forneceLimpo || forneceLimpo.length !== 14 || !numeroStr || !estabLimpo || estabLimpo.length !== 14) {
        return res.status(400).json({ error: 'Informe fornece (CNPJ emitente), numero da NF e estab (CNPJ destino).' });
    }

    const mapItemDfe = new Map();
    if (Array.isArray(linhas)) {
        for (const l of linhas) {
            const reg = l?.registro ?? l?.REGISTRO ?? l?.itemcomp ?? l?.ITEMCOMP;
            const dfe = l?.itemDfe ?? l?.ITEM_DFE ?? l?.item_dfe;
            if (reg !== undefined && reg !== null && dfe !== undefined && dfe !== null) {
                mapItemDfe.set(Number(reg), Number(dfe));
            }
        }
    }

    const connection = await pool.getConnection();
    try {
        const [rows] = await connection.query(
            `SELECT REGISTRO, registro, nota, NOTA, item, ITEM
             FROM itemcomp
             WHERE fornece = ? AND (numero = ? OR numero = CAST(? AS UNSIGNED)) AND estab = ?`,
            [forneceLimpo, numeroStr, numeroStr, estabLimpo]
        );

        if (!rows || rows.length === 0) {
            return res.status(404).json({ error: 'Nenhum registro em itemcomp para esta NF (fornece/numero/estab).' });
        }

        const upsertSql = `
            INSERT INTO itemcomp_dev_ref (ITEMCOMP, NOTA, CHAVE_DFE, ITEM_DFE)
            VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                NOTA = VALUES(NOTA),
                CHAVE_DFE = VALUES(CHAVE_DFE),
                ITEM_DFE = VALUES(ITEM_DFE)`;

        await connection.beginTransaction();
        let gravados = 0;
        let ignorados = 0;
        for (const row of rows) {
            const registro = campoItemcompRow(row, 'registro', 'REGISTRO');
            if (registro === undefined || registro === null) {
                ignorados++;
                continue;
            }
            const registroNum = Number(registro);
            const notaRaw = campoItemcompRow(row, 'nota', 'NOTA');
            const nota = parseInt(String(notaRaw).replace(/\D/g, ''), 10);
            let itemDfe = mapItemDfe.has(registroNum)
                ? mapItemDfe.get(registroNum)
                : Number(campoItemcompRow(row, 'item', 'ITEM'));
            if (!Number.isFinite(nota) || !Number.isFinite(itemDfe)) {
                ignorados++;
                continue;
            }
            await connection.query(upsertSql, [registroNum, nota, chaveLimpa, itemDfe]);
            gravados++;
        }
        await connection.commit();
        return res.json({
            gravados,
            ignorados,
            totalItemcomp: rows.length,
        });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error('Erro ao sincronizar itemcomp_dev_ref:', error);
        const msg = String(error?.message || '');
        if (/itemcomp_dev_ref/i.test(msg) && /doesn't exist|não existe|unknown table/i.test(msg)) {
            return res.status(500).json({ error: 'Tabela itemcomp_dev_ref não encontrada no banco SAC.' });
        }
        return res.status(500).json({ error: 'Falha ao gravar itemcomp_dev_ref.', detalhe: msg });
    } finally {
        connection.release();
    }
});

app.get('/detalhes.html', (req, res) => res.sendFile(path.join(__dirname, 'detalhes.html')));
app.get('/manutencao.html', (req, res) => res.sendFile(path.join(__dirname, 'manutencao.html')));
app.get('/autorizacao-recepcao-xml.html', (req, res) => res.sendFile(path.join(__dirname, 'autorizacao-recepcao-xml.html')));
app.get('/confnf.html', (req, res) => res.sendFile(path.join(__dirname, 'confnf.html')));
app.get('/mix-fornecedor.html', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.sendFile(path.join(__dirname, 'mix-fornecedor.html'));
});
app.get('/favicon.ico', (_req, res) => res.sendFile(path.join(__dirname, 'favicon.png')));
app.get('/favicon.png', (_req, res) => res.sendFile(path.join(__dirname, 'favicon.png')));

app.get('/admin/versao', (req, res) => {
    const versao = updater ? updater.lerVersaoLocal() : 'desconhecida';
    res.json({ versao, node: process.version, plataforma: process.platform });
});

/**
 * Status leve usado pela UI (badge "atualização disponível").
 * Não baixa nada e não exige token; só compara local x release pública.
 */
app.get('/admin/verificar-atualizacao', async (req, res) => {
    if (!updater) {
        return res.status(503).json({ error: 'Modulo updater nao disponivel.' });
    }
    try {
        const status = await updater.consultarStatus();
        res.json(status);
    } catch (e) {
        console.error('[ADMIN] Erro no /admin/verificar-atualizacao:', e);
        res.status(500).json({ error: e.message });
    }
});

/**
 * Reconhece IPs "internos" considerados confiáveis para acionar atualização sem token:
 *  - Loopback (127.x, ::1)
 *  - LAN privada: 10/8, 172.16/12, 192.168/16
 *  - Link-local: 169.254/16, fe80::/10
 * Em ambiente desktop o servidor roda na rede local da empresa, então é seguro
 * permitir que a UI dispare update sem o token. Para fechar isso, defina
 * UPDATE_REQUIRE_TOKEN=true no .env — passa a exigir token de qualquer origem.
 */
function ipOrigem(req) {
    let ip = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || '';
    return String(ip).replace(/^::ffff:/, '');
}
function vemDeRedeInterna(req) {
    const ip = ipOrigem(req);
    if (!ip) return false;
    if (ip === '::1' || ip === 'localhost') return true;
    if (/^127\./.test(ip)) return true;
    if (/^10\./.test(ip)) return true;
    if (/^192\.168\./.test(ip)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
    if (/^169\.254\./.test(ip)) return true;
    if (/^fe80:/i.test(ip)) return true;
    return false;
}

app.post('/admin/atualizar', async (req, res) => {
    if (!updater) {
        return res.status(503).json({ error: 'Modulo updater nao disponivel.' });
    }
    const exigirToken = String(process.env.UPDATE_REQUIRE_TOKEN || '').toLowerCase() === 'true';
    const token = req.get('X-Update-Token') || req.query.token;
    const autorizadoToken = !!UPDATE_TOKEN_ADMIN && token === UPDATE_TOKEN_ADMIN;
    const autorizadoLocal = !exigirToken && vemDeRedeInterna(req);
    if (!autorizadoToken && !autorizadoLocal) {
        const ipDetectado = ipOrigem(req);
        console.warn(`[ADMIN] /admin/atualizar bloqueado. IP origem=${ipDetectado} exigirToken=${exigirToken} tokenPresente=${!!token}`);
        if (!UPDATE_TOKEN_ADMIN) {
            return res.status(503).json({
                error: 'UPDATE_ADMIN_TOKEN nao configurado no .env (necessário para chamadas remotas).',
                ipOrigem: ipDetectado
            });
        }
        return res.status(401).json({ error: 'Token invalido.', ipOrigem: ipDetectado });
    }
    try {
        const forcar = String(req.query.force || req.body?.force || '').toLowerCase() === 'true';
        const r = await updater.verificarEAtualizar({ forcar });
        res.json(r);
        if (r.atualizado) {
            updater.reiniciarProcesso();
        }
    } catch (e) {
        console.error('[ADMIN] Erro no /admin/atualizar:', e);
        res.status(500).json({ error: e.message });
    }
});

installAuthGate(app, authOpts);

// Middleware estático deve vir depois das rotas de API e do gate de sessão
app.use(express.static(__dirname, {
    setHeaders: (res, filePath) => {
        if (String(filePath).toLowerCase().endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        }
    }
}));

// Iniciar servidor e testar conexão
async function iniciarServidor() {
    console.log('\n==================================================');
    console.log('  Consulta NF-e :: Iniciando Servidor');
    console.log('==================================================\n');
    if (updater) {
        console.log(`[INFO] Versao instalada: ${updater.lerVersaoLocal()}`);
    }
    console.log(`[INFO] Iniciando servidor na porta ${PORT}...`);
    console.log('[INFO] Pressione Ctrl+C para parar o servidor\n');

    app.listen(PORT, () => {
        console.log(`\n[INFO] Servidor rodando em http://localhost:${PORT}`);
        console.log(`[INFO] Classificacao NF-e: ${nfeObsAtivo() ? 'ATIVA' : 'desligada'} (NFE_OBS_ATIVO no .env)\n`);
    });

    if (updater) {
        try {
            const atualizou = await updater.executarNoBoot();
            if (atualizou) {
                updater.reiniciarProcesso();
                return;
            }
        } catch (e) {
            console.error('[UPDATER] Falha na verificacao inicial:', e.message);
        }
        const intervalo = Number(process.env.UPDATE_INTERVAL_H) || 6;
        updater.agendarVerificacoes(intervalo);
        console.log(`[INFO] Verificacao de atualizacao a cada ${intervalo}h.`);
    }

    const conexaoOk = await testarConexao();
    if (!conexaoOk) {
        console.error('\n[AVISO] Banco indisponível no momento. A página de login está no ar; o login depende do MySQL.\n');
    }
}

iniciarServidor();
