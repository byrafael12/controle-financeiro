/**
 * Controle Financeiro: backup automático no Google Drive, 2 vezes por semana (Entrega 5.7; semanal desde 26/10/2026,
 * segunda e quinta desde 31/10/2026, para o Supabase nunca ficar 1 semana sem acesso).
 * Roda no Google Apps Script da conta de Rafael, na nuvem do Google. Não depende do notebook.
 *
 * O que faz, toda segunda-feira e toda quinta-feira (entre 8h e 9h, horário de Brasília):
 *   1. Lê todas as tabelas do app pelas funções de backup do banco (backup_ler), com a chave BACKUP_CHAVE.
 *      Sem login: desde 17/12/2026 o Supabase recusa a verificação em duas etapas feita pelo Apps Script
 *      ("mfa_ip_address_mismatch": o Google faz o pedido do código e a confirmação por endereços de internet diferentes).
 *      O banco guarda só a impressão digital (SHA-256) da chave e devolve só os dados do dono dela (supabase/09-backup-por-chave.sql).
 *   2. Monta o JSON no mesmo formato do botão "Baixar backup" do app (dá para restaurar no app).
 *   3. Grava o arquivo na pasta do Drive informada e confere o tamanho gravado.
 *   4. Marca no app a data do último backup (backup_marcar).
 *   5. O primeiro backup de cada mês é o "mensal": só nele vai o e-mail de OK.
 *      Se falhar, tenta de novo sozinho 1 hora depois (backupRepetir); o e-mail de FALHOU só vai se a segunda tentativa
 *      também falhar, com o motivo exato das duas (desde 09/11/2026). Se a segunda der certo, vai um e-mail avisando.
 *   6. Organiza a pasta: guarda os mensais dos últimos 24 meses e os 16 backups mais recentes (cerca de 8 semanas);
 *      os mais antigos vão para a lixeira do Drive (recuperáveis por 30 dias).
 *
 * Manter o Supabase ativo (desde 02/12/2026): o plano grátis pausa o projeto quando o banco tem pouca consulta
 * numa semana. A cada 6 horas, "manterAtivo" faz uma consulta pequena (backup_ping, só leitura, nada muda).
 * Falha isolada não manda e-mail; 4 falhas seguidas (1 dia) mandam 1 e-mail.
 *
 * Configuração: Configurações do projeto > Propriedades do script:
 *   EMAIL        e-mail para os avisos de OK e FALHOU (e o e-mail de login do app, usado no comando de criarChaveBackup)
 *   PASTA_ID     id da pasta do Drive (o trecho final do endereço da pasta)
 *   BACKUP_CHAVE criada pela função "criarChaveBackup" (não digite à mão). Não mostre a ninguém.
 * SENHA e TOTP_CHAVE não são mais usadas desde 17/12/2026: depois do primeiro backup OK, apague as duas.
 * Primeira vez: rode "criarChaveBackup", cole no SQL Editor do Supabase o comando que ele mostrar, rode "testarAgora"
 * e uma vez "instalarAgendamento" (3 acionadores: backup na segunda, backup na quinta e manterAtivo a cada 6 horas).
 */

const SUPABASE_URL = "https://vktqyguhdgawstlbvwkh.supabase.co";
// Chave pública por definição (publishable). Quem protege os dados é o login + RLS.
const SUPABASE_CHAVE_PUBLICA = "sb_publishable_lAcGjKk6Kn5Yo445pHIUVQ_PykVdfSQ";
const FUSO = "America/Sao_Paulo";

// Tabela do banco -> coleção do app, com os nomes dos campos (banco -> app)
const TABELAS = [
  { tabela: "categorias", colecao: "categorias", chave: "id", ordem: "id",
    campos: { tipo: "tipo", nome: "nome", cor: "cor", ordem: "ordem", ativa: "ativa" } },
  { tabela: "cartoes", colecao: "cartoes", chave: "id", ordem: "id",
    campos: { nome: "nome", dia_melhor_compra: "diaMelhorCompra", dia_vencimento: "diaVencimento", ordem: "ordem", ativo: "ativo" } },
  { tabela: "contas_fixas", colecao: "contasFixas", chave: "id", ordem: "id",
    campos: { descricao: "descricao", categoria_id: "categoriaId", forma_pagamento: "formaPagamento", cartao_id: "cartaoId",
      dia_vencimento: "diaVencimento", valor_estimado_centavos: "valorEstimadoCentavos", ativa: "ativa",
      tipo: "tipo", reembolso_de: "reembolsoDe" } },
  { tabela: "orcamentos", colecao: "orcamentos", chave: "categoria_id", ordem: "categoria_id",
    campos: { valor_planejado_centavos: "valorPlanejadoCentavos" } },
  { tabela: "geracoes", colecao: "geracoes", chave: "mes", ordem: "mes",
    campos: { contas: "contas", atualizado_em: "atualizadoEm" } },
  { tabela: "config", colecao: "config", chave: null, ordem: "user_id",
    campos: { fixas_desde: "fixasDesde", ultimo_backup_baixado: "ultimoBackupBaixado", versao_esquema: "versaoEsquema", criado_em: "criadoEm" } },
  { tabela: "faturas_pagas", colecao: "faturasPagas", chave: "id", ordem: "id",
    campos: { cartao_id: "cartaoId", competencia: "competencia", pago_em: "pagoEm" } },
  { tabela: "importacoes", colecao: "importacoes", chave: "id", ordem: "id",
    campos: { criado_em: "criadoEm", arquivo: "arquivo", tipo: "tipo", cartao_id: "cartaoId", competencia: "competencia",
      resumo: "resumo", desfazer: "desfazer", desfeita_em: "desfeitaEm" } },
  { tabela: "lancamentos", colecao: "lancamentos", chave: "id", ordem: "id",
    campos: { tipo: "tipo", descricao: "descricao", valor_centavos: "valorCentavos", data: "data", competencia: "competencia",
      categoria_id: "categoriaId", forma_pagamento: "formaPagamento", cartao_id: "cartaoId", status: "status", parcela: "parcela",
      grupo_parcela: "grupoParcela", conta_fixa_id: "contaFixaId", reembolso: "reembolso", reembolso_quem: "reembolsoQuem",
      reembolso_de: "reembolsoDe", observacao: "observacao", origem: "origem", versao_esquema: "versaoEsquema",
      criado_em: "criadoEm", atualizado_em: "atualizadoEm", consumo_m3: "consumoM3", faturado_kg: "faturadoKg", importacao_id: "importacaoId" } }
];

const PADRAO_ARQUIVO = /^backup-controle-financeiro-(\d{4}-\d{2})-(\d{2})\.json$/;
const MENSAIS_GUARDADOS = 24;
const SEMANAIS_GUARDADOS = 16; // 2 por semana = cerca de 8 semanas

/** Agendado: roda toda segunda-feira e toda quinta-feira. */
function backupSemanal() { executarBackup(false); }

/** Segunda tentativa automática, 1 hora depois de uma falha (criada pelo próprio script e apagada ao rodar). */
function backupRepetir() {
  for (const g of ScriptApp.getProjectTriggers()) if (g.getHandlerFunction() === "backupRepetir") ScriptApp.deleteTrigger(g);
  executarBackup(true);
}

function executarBackup(ehRepeticao) {
  const props = PropertiesService.getScriptProperties();
  const email = props.getProperty("EMAIL");
  try {
    const pasta = DriveApp.getFolderById(props.getProperty("PASTA_ID"));
    const mesAtual = Utilities.formatDate(new Date(), FUSO, "yyyy-MM");
    const ehMensal = !listarBackups(pasta).some(function (b) { return b.mes === mesAtual; });
    const resumo = fazerBackup(props);
    const limpeza = organizarPasta(pasta);
    const primeiraFalha = props.getProperty("ERRO_PRIMEIRA_TENTATIVA");
    props.deleteProperty("ERRO_PRIMEIRA_TENTATIVA");
    if (ehRepeticao && primeiraFalha) {
      MailApp.sendEmail(email, "Backup do Controle Financeiro: OK na segunda tentativa (" + resumo.arquivo + ")",
        "A primeira tentativa de hoje falhou e a segunda, 1 hora depois, deu certo. Não precisa fazer nada.\n\n" +
        "Primeira tentativa: " + primeiraFalha + "\n\nArquivo: " + resumo.arquivo + " · Lançamentos: " + resumo.lancamentos +
        "\n\nLink da pasta: " + resumo.linkPasta);
    } else if (ehMensal) {
      MailApp.sendEmail(email, "Backup mensal do Controle Financeiro: OK (" + resumo.arquivo + ")",
        "Backup mensal salvo no Google Drive. Os outros backups continuam toda segunda e quinta-feira, sem e-mail.\n\n" +
        "Arquivo: " + resumo.arquivo + "\nTamanho: " + resumo.tamanho + " bytes\n" +
        "Lançamentos: " + resumo.lancamentos + "\nCategorias: " + resumo.categorias + " · Cartões: " + resumo.cartoes +
        " · Contas fixas: " + resumo.fixas + "\nArquivos antigos enviados para a lixeira: " + limpeza +
        "\n\nLink da pasta: " + resumo.linkPasta);
    }
  } catch (erro) {
    const hora = Utilities.formatDate(new Date(), FUSO, "dd/MM HH:mm");
    if (!ehRepeticao) {
      // Primeira falha do dia: sem e-mail; tenta de novo sozinho em 1 hora
      props.setProperty("ERRO_PRIMEIRA_TENTATIVA", hora + ": " + erro.message);
      for (const g of ScriptApp.getProjectTriggers()) if (g.getHandlerFunction() === "backupRepetir") ScriptApp.deleteTrigger(g);
      ScriptApp.newTrigger("backupRepetir").timeBased().after(60 * 60 * 1000).create();
      Logger.log("Falhou; nova tentativa automática em 1 hora. Motivo: " + erro.message);
      return;
    }
    const primeira = props.getProperty("ERRO_PRIMEIRA_TENTATIVA") || "(sem registro)";
    props.deleteProperty("ERRO_PRIMEIRA_TENTATIVA");
    MailApp.sendEmail(email, "Backup do Controle Financeiro: FALHOU",
      "O backup automático de hoje não foi feito (2 tentativas, com 1 hora de intervalo).\n\n" +
      "Primeira tentativa: " + primeira + "\n\nSegunda tentativa (" + hora + "): " + erro.message +
      "\n\nFaça pelo app: Ajustes > Baixar backup completo (JSON), e me mostre esta mensagem.");
    throw erro;
  }
}

/** Mantido para o agendamento antigo (dia 1) não falhar enquanto não for trocado. */
function backupMensal() { backupSemanal(); }

// Backups desta pasta criados por este script (pelo nome), do mais novo para o mais antigo
function listarBackups(pasta) {
  const lista = [];
  const arquivos = pasta.getFiles();
  while (arquivos.hasNext()) {
    const f = arquivos.next();
    const m = PADRAO_ARQUIVO.exec(f.getName());
    if (m) lista.push({ arquivo: f, mes: m[1], data: m[1] + "-" + m[2], criado: f.getDateCreated().getTime() });
  }
  return lista.sort(function (a, b) { return b.data.localeCompare(a.data) || b.criado - a.criado; });
}

// Mensal = o primeiro backup de cada mês. Fica: mensais dos últimos 24 meses + os 16 backups mais recentes.
function organizarPasta(pasta) {
  const lista = listarBackups(pasta);
  const primeiroDoMes = {};
  for (let i = lista.length - 1; i >= 0; i--) if (!primeiroDoMes[lista[i].mes]) primeiroDoMes[lista[i].mes] = lista[i];
  const meses = Object.keys(primeiroDoMes).sort().reverse().slice(0, MENSAIS_GUARDADOS);
  const manter = new Set(lista.slice(0, SEMANAIS_GUARDADOS).concat(meses.map(function (m) { return primeiroDoMes[m]; })));
  let enviados = 0;
  for (const b of lista) {
    if (!manter.has(b)) { b.arquivo.setTrashed(true); enviados++; }
  }
  return enviados;
}

/** Para testar na hora, pelo botão Executar. */
function testarAgora() {
  const resumo = fazerBackup(PropertiesService.getScriptProperties());
  Logger.log("OK: " + JSON.stringify(resumo));
}

function fazerBackup(props) {
  const chave = props.getProperty("BACKUP_CHAVE");
  const pastaId = props.getProperty("PASTA_ID");
  if (!chave) throw new Error("Falta a BACKUP_CHAVE nas Propriedades do script. Rode criarChaveBackup e siga o que ele mostrar.");
  if (!pastaId) throw new Error("Falta a PASTA_ID nas Propriedades do script.");

  const colecoes = {};
  for (const t of TABELAS) colecoes[t.colecao] = lerTabela(chave, t);
  if (!colecoes.lancamentos.length) throw new Error("O banco devolveu 0 lançamentos. Backup não gravado, para não guardar um arquivo vazio.");
  if (!colecoes.categorias.length) throw new Error("O banco devolveu 0 categorias. Backup não gravado.");
  conferirLancamentos(colecoes.lancamentos);

  const agora = new Date();
  const dados = { app: "controle-financeiro", versaoEsquema: 1, geradoEm: agora.toISOString(), origem: "backup-automatico-apps-script", colecoes: colecoes };
  const texto = JSON.stringify(dados, null, 1);
  const nome = "backup-controle-financeiro-" + Utilities.formatDate(agora, FUSO, "yyyy-MM-dd") + ".json";

  const pasta = DriveApp.getFolderById(pastaId);
  const arquivo = pasta.createFile(Utilities.newBlob(texto, "application/json", nome));
  const tamanhoGravado = arquivo.getSize();
  const tamanhoEsperado = Utilities.newBlob(texto).getBytes().length;
  if (tamanhoGravado !== tamanhoEsperado) throw new Error("Arquivo gravado com tamanho diferente (" + tamanhoGravado + " de " + tamanhoEsperado + " bytes).");

  marcarUltimoBackup(chave, agora.toISOString());
  return {
    arquivo: nome, tamanho: tamanhoGravado, lancamentos: colecoes.lancamentos.length, categorias: colecoes.categorias.length,
    cartoes: colecoes.cartoes.length, fixas: colecoes.contasFixas.length, linkPasta: pasta.getUrl()
  };
}

// Chama uma função de backup do banco (supabase/09-backup-por-chave.sql) pela chave pública. Sem login.
function chamarFuncao(nome, corpo) {
  const r = UrlFetchApp.fetch(SUPABASE_URL + "/rest/v1/rpc/" + nome, {
    method: "post", contentType: "application/json", muteHttpExceptions: true,
    headers: { apikey: SUPABASE_CHAVE_PUBLICA, Authorization: "Bearer " + SUPABASE_CHAVE_PUBLICA },
    payload: JSON.stringify(corpo)
  });
  const codigo = r.getResponseCode();
  if (codigo === 200) return JSON.parse(r.getContentText());
  const motivo = resumoResposta(r);
  if (/recusada/i.test(motivo)) throw new Error("Chave de backup recusada pelo banco (" + nome + "). Confira a BACKUP_CHAVE: rode criarChaveBackup e siga o que ele mostrar.");
  if (codigo === 404) throw new Error("Função " + nome + " não encontrada no banco (código 404). Rode supabase/09-backup-por-chave.sql no SQL Editor.");
  throw new Error("Chamada " + nome + " falhou (código " + codigo + " " + motivo + ").");
}

/**
 * Rode uma vez pelo botão Executar: cria a chave do backup, guarda em BACKUP_CHAVE e mostra no registro o comando
 * para colar no SQL Editor do Supabase. A chave em si não aparece em lugar nenhum; o comando leva só a impressão digital dela.
 * Se já existir uma chave, ela é trocada por uma nova (a antiga para de funcionar quando o comando novo for rodado).
 */
function criarChaveBackup() {
  const props = PropertiesService.getScriptProperties();
  const chave = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, "");
  props.setProperty("BACKUP_CHAVE", chave);
  const email = props.getProperty("EMAIL") || "SEU-EMAIL-DE-LOGIN-DO-APP";
  Logger.log("Chave criada e guardada em BACKUP_CHAVE. Agora cole este comando no SQL Editor do Supabase (projeto vktqyguhdgawstlbvwkh) e clique em Run:\n\n" +
    "insert into public.backup_chave (user_id, hash_chave) select id, '" + impressaoDigital(chave) + "' from auth.users where email = '" + email +
    "' on conflict (id) do update set user_id = excluded.user_id, hash_chave = excluded.hash_chave, criado_em = now();\n\n" +
    "O resultado deve ser \"Success. No rows returned\" (1 linha gravada). Depois rode testarAgora aqui.");
}

// SHA-256 da chave, em hexadecimal (o mesmo cálculo que o banco faz)
function impressaoDigital(chave) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, chave, Utilities.Charset.UTF_8)
    .map(function (b) { return ((b & 255) + 256).toString(16).slice(1); }).join("");
}

// Resumo curto da resposta de erro do Supabase (código e mensagem), sem dados sensíveis
function resumoResposta(r) {
  const texto = r.getContentText() || "";
  try {
    const j = JSON.parse(texto);
    return ((j.error_code || j.code || j.error || "") + " " + (j.msg || j.message || j.error_description || "")).trim().slice(0, 200);
  } catch (e) {
    return texto.slice(0, 200);
  }
}

// Lê a tabela inteira em páginas de 1000 (limite do Supabase por pedido)
function lerTabela(chave, t) {
  const docs = [];
  for (let inicio = 0; ; inicio += 1000) {
    const linhas = chamarFuncao("backup_ler", { chave: chave, tabela: t.tabela, inicio: inicio });
    if (!Array.isArray(linhas)) throw new Error("Não consegui ler " + t.tabela + " (resposta inesperada do banco).");
    for (const linha of linhas) {
      const doc = { id: t.chave ? linha[t.chave] : "geral" };
      for (const coluna in t.campos) if (coluna in linha) doc[t.campos[coluna]] = linha[coluna];
      docs.push(doc);
    }
    if (linhas.length < 1000) break;
  }
  return docs;
}

function conferirLancamentos(lancs) {
  const ids = {};
  for (const l of lancs) {
    if (ids[l.id]) throw new Error("Lançamento repetido no banco: " + l.id);
    ids[l.id] = true;
    if (!l.tipo || !l.descricao || typeof l.valorCentavos !== "number" || !l.data || !l.competencia || !l.categoriaId || !l.status) {
      throw new Error("Lançamento incompleto: " + l.id);
    }
  }
}

// Faz o app parar de mostrar o lembrete "backup deste mês ainda não foi baixado"
function marcarUltimoBackup(chave, quando) {
  try {
    const n = chamarFuncao("backup_marcar", { chave: chave, quando: quando });
    if (n !== 1) Logger.log("Aviso: a data do backup não foi marcada no app (" + n + " linhas).");
  } catch (e) {
    Logger.log("Aviso: não consegui marcar a data do backup no app (" + e.message + ").");
  }
}

/**
 * Agendado a cada 6 horas: uma consulta pequena ao banco, para o Supabase não pausar o projeto por falta de uso.
 * Chama backup_ping com a BACKUP_CHAVE (conta 1 linha da tabela config do dono da chave). Nada é gravado.
 * Falha isolada fica só no registro; na 4ª falha seguida (cerca de 1 dia) vai 1 e-mail.
 */
function manterAtivo() {
  const props = PropertiesService.getScriptProperties();
  try {
    const chave = props.getProperty("BACKUP_CHAVE");
    if (!chave) throw new Error("Falta a BACKUP_CHAVE nas Propriedades do script. Rode criarChaveBackup.");
    const linhas = chamarFuncao("backup_ping", { chave: chave });
    const falhasAntes = Number(props.getProperty("FALHAS_MANTER_ATIVO") || 0);
    props.deleteProperty("FALHAS_MANTER_ATIVO");
    Logger.log("Supabase respondeu 200 (config: " + linhas + " linha)" + (falhasAntes ? "; voltou a funcionar depois de " + falhasAntes + " falha(s)" : "") + ".");
  } catch (erro) {
    const falhas = Number(props.getProperty("FALHAS_MANTER_ATIVO") || 0) + 1;
    props.setProperty("FALHAS_MANTER_ATIVO", String(falhas));
    Logger.log("manterAtivo falhou (" + falhas + "ª seguida): " + erro.message);
    if (falhas === 4) {
      MailApp.sendEmail(props.getProperty("EMAIL"), "Controle Financeiro: consulta para manter o Supabase ativo falhou 4 vezes",
        "A consulta automática a cada 6 horas falhou 4 vezes seguidas (cerca de 1 dia). Se continuar, o Supabase pode pausar o projeto " +
        "por falta de uso no plano grátis.\n\nÚltimo motivo: " + erro.message +
        "\n\nPara garantir agora: abra o app (ou o painel do Supabase). Depois me mostre esta mensagem.");
    }
  }
}

/** Rode uma vez: cria os agendamentos (backup toda segunda e quinta-feira, entre 8h e 9h de Brasília, e manterAtivo a cada 6 horas)
 *  e apaga os anteriores. Rodar de novo não duplica. */
function instalarAgendamento() {
  for (const g of ScriptApp.getProjectTriggers()) {
    if (["backupMensal", "backupSemanal", "backupRepetir", "manterAtivo"].indexOf(g.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(g);
  }
  ScriptApp.newTrigger("backupSemanal").timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(8).inTimezone(FUSO).create();
  ScriptApp.newTrigger("backupSemanal").timeBased().onWeekDay(ScriptApp.WeekDay.THURSDAY).atHour(8).inTimezone(FUSO).create();
  ScriptApp.newTrigger("manterAtivo").timeBased().everyHours(6).create();
  Logger.log("Agendamentos criados: backup toda segunda-feira e toda quinta-feira, entre 8h e 9h (horário de Brasília), " +
    "e manterAtivo a cada 6 horas. Acionadores: " + ScriptApp.getProjectTriggers().length + ".");
}
