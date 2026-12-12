'use strict';

/**
 * Adaptador NF-e do módulo Agenda de Recebimento.
 * Validação de chave, preview, XML/header, SEFAZ e compra — sem editar Consulta NF-e.
 */

const { consultarStatusPorChave } = require('../../../sefaz-service');

const MAPA_UF = {
  '11': 'RO', '12': 'AC', '13': 'AM', '14': 'RR', '15': 'PA', '16': 'AP', '17': 'TO',
  '21': 'MA', '22': 'PI', '23': 'CE', '24': 'RN', '25': 'PB', '26': 'PE', '27': 'AL',
  '28': 'SE', '29': 'BA', '31': 'MG', '32': 'ES', '33': 'RJ', '35': 'SP', '41': 'PR',
  '42': 'SC', '43': 'RS', '50': 'MS', '51': 'MT', '52': 'GO', '53': 'DF'
};

function soDigitos(valor) {
  return String(valor || '').replace(/\D/g, '');
}

function normalizarChave(valor) {
  return soDigitos(valor);
}

function validarDigitoVerificador(chave) {
  if (!/^\d{44}$/.test(chave)) return false;
  const numeros = chave.slice(0, -1);
  const dvInformado = parseInt(chave.slice(-1), 10);
  let soma = 0;
  let peso = 2;
  for (let i = numeros.length - 1; i >= 0; i -= 1) {
    soma += parseInt(numeros[i], 10) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const resto = soma % 11;
  const dvCalculado = resto < 2 ? 0 : 11 - resto;
  return dvCalculado === dvInformado;
}

function validarChave(valor) {
  const chave = normalizarChave(valor);
  if (!/^\d{44}$/.test(chave)) {
    return { ok: false, chave: '', erro: 'Chave deve ter 44 dígitos.' };
  }
  if (!validarDigitoVerificador(chave)) {
    return { ok: false, chave, erro: 'Dígito verificador da chave inválido.' };
  }
  return { ok: true, chave, erro: null };
}

function extrairPreviewChave(valor) {
  const { ok, chave } = validarChave(valor);
  if (!ok) return null;
  const ano = `20${chave.slice(2, 4)}`;
  const mes = chave.slice(4, 6);
  return {
    chave,
    ufCodigo: chave.slice(0, 2),
    uf: MAPA_UF[chave.slice(0, 2)] || chave.slice(0, 2),
    ano,
    mes,
    cnpjEmitente: chave.slice(6, 20),
    modelo: chave.slice(20, 22),
    serie: String(parseInt(chave.slice(22, 25), 10)),
    numero: String(parseInt(chave.slice(25, 34), 10)),
    ambiente: chave.slice(34, 35) === '1' ? 'Produção' : 'Homologação'
  };
}

function linksDocumento(chaveRaw) {
  const chave = normalizarChave(chaveRaw);
  if (!/^\d{44}$/.test(chave)) return null;
  return {
    danfe: `/danfe/${chave}`,
    xml: `/xml/${chave}`
  };
}

function toArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function parseDecimal(value, fallback = 0) {
  if (value == null || value === '') return fallback;
  const n = Number(String(value).replace(',', '.'));
  return Number.isFinite(n) ? n : fallback;
}

function extrairInfNfe(resultado) {
  const raiz = resultado && (resultado.nfeProc || resultado.NFe || resultado);
  const nfe = raiz.NFe || raiz.nfe || raiz;
  const inf = nfe.infNFe || nfe.infNfe || nfe;
  if (Array.isArray(inf)) return inf[0] || {};
  return inf || {};
}

function extrairProt(resultado) {
  const raiz = resultado && (resultado.nfeProc || resultado);
  const prot = raiz.protNFe || raiz.protNfe || {};
  const inf = prot.infProt || prot.infprot || prot;
  return Array.isArray(inf) ? (inf[0] || {}) : (inf || {});
}

/** Espelha confnf-api.montarHeaderNfe — só no adaptador. */
function montarHeaderNfe(infNFe, prot) {
  const ide = infNFe.ide || {};
  const emit = infNFe.emit || {};
  const dest = infNFe.dest || {};
  const transp = infNFe.transp || {};
  const volume = toArray(transp.vol)[0] || {};
  const total = (infNFe.total && (infNFe.total.ICMSTot || infNFe.total)) || {};
  return {
    chave: infNFe.Id ? String(infNFe.Id).replace(/^NFe/, '') : '',
    numero: String(ide.nNF || ''),
    serie: String(ide.serie || ''),
    dhEmi: ide.dhEmi || ide.dEmi || '',
    emitente: {
      cnpj: soDigitos(emit.CNPJ || emit.CPF || ''),
      nome: emit.xNome || ''
    },
    destinatario: {
      cnpj: soDigitos(dest.CNPJ || dest.CPF || ''),
      nome: dest.xNome || ''
    },
    volumes: parseInt(volume.qVol || 0, 10) || 0,
    valorNf: parseDecimal(total.vNF, 0),
    transportadora: (transp.transporta && (transp.transporta.xNome || '')) || '',
    placa: (() => {
      const raw =
        (toArray(transp.vol)[0] && toArray(transp.vol)[0].placa) ||
        (transp.veicTransp && transp.veicTransp.placa) ||
        '';
      return String(raw || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/gi, '')
        .slice(0, 8);
    })()
  };
}

async function parseXmlParaHeader(xml2js, xml) {
  if (!xml || !xml2js) return null;
  const texto = Buffer.isBuffer(xml) ? xml.toString('utf8') : String(xml);
  const parser = new xml2js.Parser({
    explicitArray: false,
    tagNameProcessors: [xml2js.processors.stripPrefix],
    ignoreAttrs: false,
    mergeAttrs: true
  });
  const resultado = await parser.parseStringPromise(texto);
  const inf = extrairInfNfe(resultado);
  const prot = extrairProt(resultado);
  return montarHeaderNfe(inf, prot);
}

async function buscarLocal(getPool, chave, estab) {
  if (typeof getPool !== 'function') return null;
  const pool = getPool();
  const params = [chave];
  let sql = `SELECT IDNFE_XML, CHAVE, RAZAO, VALOR, EMISSAO, STATUS, TPNF, CNPJ_CPF, ESTAB, XML
             FROM nfe_xml n WHERE n.CHAVE = ?`;
  if (estab) {
    sql += ' AND REPLACE(REPLACE(REPLACE(IFNULL(n.ESTAB,\'\'),\'.\',\'\'),\'/\',\'\'),\'-\',\'\') = ?';
    params.push(soDigitos(estab));
  }
  sql += ' LIMIT 1';
  try {
    const [rows] = await pool.query(sql, params);
    return rows && rows[0] ? rows[0] : null;
  } catch (err) {
    console.warn('[AR] buscarLocal:', err.message);
    return null;
  }
}

async function obterCertEstab(getPool, estab) {
  if (typeof getPool !== 'function' || !estab) return null;
  const [rows] = await getPool().query(
    'SELECT CNPJ, CERTIFICADO_NFE, UF FROM ESTAB WHERE CNPJ = ? LIMIT 1',
    [soDigitos(estab)]
  );
  return rows && rows[0] ? rows[0] : null;
}

async function consultarSefazStatus(getPool, chave, estab) {
  const cert = await obterCertEstab(getPool, estab);
  if (!cert || !cert.CERTIFICADO_NFE || !cert.UF) {
    return {
      ok: false,
      pendente: true,
      situacao: null,
      label: 'Situação não confirmada',
      aviso: 'Certificado/UF do estabelecimento indisponível para consultar a SEFAZ.'
    };
  }
  try {
    const tpAmb = process.env.SEFAZ_TPAMB || '1';
    const status = await consultarStatusPorChave(chave, cert.CERTIFICADO_NFE, cert.UF, { tpAmb });
    const situacao = String((status && status.situacao) || '').toLowerCase();
    const label = (status && status.label) || situacao || 'Desconhecida';
    const bloqueia = situacao === 'cancelada' || situacao === 'denegada';
    return {
      ok: true,
      pendente: false,
      situacao,
      label,
      bloqueia,
      motivoBloqueio: bloqueia ? `NF-e ${label} na SEFAZ — não pode ser registrada.` : null,
      raw: status
    };
  } catch (err) {
    console.warn('[AR] SEFAZ status:', err.message);
    return {
      ok: false,
      pendente: true,
      situacao: null,
      label: 'Situação não confirmada',
      aviso: err.message || 'Consulta à SEFAZ indisponível.',
      bloqueia: false
    };
  }
}

async function estaLancadaNoErp(getPool, chave) {
  if (typeof getPool !== 'function') return false;
  try {
    const [rows] = await getPool().query(
      'SELECT 1 AS ok FROM compra WHERE CHAVE_NFE = ? LIMIT 1',
      [chave]
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch (err) {
    console.warn('[AR] compra:', err.message);
    return false;
  }
}

/**
 * Bipa/valida chave: dados da nota + SEFAZ + links + lançada no ERP.
 */
async function biparChave(opts) {
  const {
    getPool,
    xml2js,
    chaveRaw,
    estab,
    consultarSefaz = true
  } = opts || {};

  const validacao = validarChave(chaveRaw);
  if (!validacao.ok) {
    return { ok: false, erro: validacao.erro, chave: validacao.chave };
  }
  const chave = validacao.chave;
  const preview = extrairPreviewChave(chave);
  const links = linksDocumento(chave);

  const row = await buscarLocal(getPool, chave, estab);
  let header = null;
  if (row && row.XML && xml2js) {
    try {
      header = await parseXmlParaHeader(xml2js, row.XML);
    } catch (err) {
      console.warn('[AR] parse XML:', err.message);
    }
  }

  const numero = (header && header.numero) || (preview && preview.numero) || '';
  const serie = (header && header.serie) || (preview && preview.serie) || '';
  const cnpj = (header && header.emitente && header.emitente.cnpj)
    || (row && soDigitos(row.CNPJ_CPF))
    || (preview && preview.cnpjEmitente)
    || '';
  const emitente = (header && header.emitente && header.emitente.nome)
    || (row && row.RAZAO)
    || '';
  const volumes = (header && header.volumes) || 0;
  const valorNf = (header && header.valorNf)
    || (row && parseDecimal(row.VALOR, 0))
    || null;
  const transportadora = (header && header.transportadora) || '';
  const placa = (header && header.placa) || '';

  let sefaz = {
    ok: true,
    pendente: false,
    situacao: null,
    label: 'Não consultada',
    bloqueia: false
  };
  if (consultarSefaz) {
    const estabConsulta = soDigitos(estab) || (row && soDigitos(row.ESTAB)) || '';
    sefaz = await consultarSefazStatus(getPool, chave, estabConsulta);
  }

  if (sefaz.bloqueia) {
    return {
      ok: false,
      bloqueado: true,
      erro: sefaz.motivoBloqueio || 'NF-e bloqueada pela SEFAZ.',
      chave,
      numero,
      serie,
      cnpj,
      emitente,
      sefaz,
      links
    };
  }

  const lancadaNoErp = await estaLancadaNoErp(getPool, chave);

  return {
    ok: true,
    chave,
    numero,
    serie,
    cnpj,
    emitente,
    volumes,
    valorNf,
    transportadora,
    placa,
    encontradoLocal: Boolean(row),
    lancadaNoErp,
    sefaz_pendente: Boolean(sefaz.pendente),
    sefaz,
    aviso: sefaz.aviso || null,
    links,
    preview
  };
}

module.exports = {
  soDigitos,
  normalizarChave,
  validarDigitoVerificador,
  validarChave,
  extrairPreviewChave,
  linksDocumento,
  montarHeaderNfe,
  parseXmlParaHeader,
  buscarLocal,
  consultarSefazStatus,
  estaLancadaNoErp,
  biparChave
};
