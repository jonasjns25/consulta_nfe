-- Agenda de Recebimento — 001_criar_tabelas.sql
-- MySQL 5.6+ / schema confnf / prefixo ar_
-- Idempotente: CREATE TABLE IF NOT EXISTS

CREATE TABLE IF NOT EXISTS `ar_migracao` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `script` VARCHAR(120) NOT NULL,
  `checksum` VARCHAR(64) NOT NULL DEFAULT '',
  `aplicado_em` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ar_migracao_script` (`script`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ar_parametro` (
  `loja_id` VARCHAR(14) NOT NULL,
  `espera_atencao_min` INT NOT NULL DEFAULT 45,
  `espera_critico_min` INT NOT NULL DEFAULT 90,
  `descarga_atencao_min` INT NOT NULL DEFAULT 60,
  `descarga_critico_min` INT NOT NULL DEFAULT 120,
  `tolerancia_agenda_min` INT NOT NULL DEFAULT 30,
  `capacidade_portao` INT NOT NULL DEFAULT 1,
  `voz_monitor` TINYINT(1) NOT NULL DEFAULT 1,
  `janela_inicio` TIME NOT NULL DEFAULT '06:00:00',
  `janela_fim` TIME NOT NULL DEFAULT '18:00:00',
  `pedidos_habilitados` TINYINT(1) NOT NULL DEFAULT 0,
  `multi_loja_habilitado` TINYINT(1) NOT NULL DEFAULT 0,
  `multi_doca_habilitado` TINYINT(1) NOT NULL DEFAULT 0,
  `doca_id_padrao` INT NOT NULL DEFAULT 1,
  `chamada_carga_id` BIGINT UNSIGNED DEFAULT NULL,
  `chamada_ate` DATETIME DEFAULT NULL,
  `criado_em` DATETIME NOT NULL,
  `atualizado_em` DATETIME NOT NULL,
  `criado_por` VARCHAR(20) NOT NULL DEFAULT '',
  `atualizado_por` VARCHAR(20) NOT NULL DEFAULT '',
  PRIMARY KEY (`loja_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ar_fornecedor` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `loja_id` VARCHAR(14) NOT NULL,
  `cnpj` VARCHAR(14) NOT NULL,
  `nome` VARCHAR(120) NOT NULL DEFAULT '',
  `tipo_carga` CHAR(1) NOT NULL DEFAULT 'S',
  `transportadora` VARCHAR(120) NOT NULL DEFAULT '',
  `tempo_medio_descarga_min` INT DEFAULT NULL,
  `usos` INT NOT NULL DEFAULT 0,
  `ultimo_em` DATETIME DEFAULT NULL,
  `ativo` TINYINT(1) NOT NULL DEFAULT 1,
  `criado_em` DATETIME NOT NULL,
  `atualizado_em` DATETIME NOT NULL,
  `criado_por` VARCHAR(20) NOT NULL DEFAULT '',
  `atualizado_por` VARCHAR(20) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ar_forn_loja_cnpj` (`loja_id`, `cnpj`),
  KEY `idx_ar_forn_cnpj` (`cnpj`),
  KEY `idx_ar_forn_nome` (`loja_id`, `nome`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ar_motorista` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `loja_id` VARCHAR(14) NOT NULL,
  `telefone` VARCHAR(15) NOT NULL,
  `nome` VARCHAR(120) NOT NULL DEFAULT '',
  `placa` VARCHAR(8) NOT NULL DEFAULT '',
  `transportadora` VARCHAR(120) NOT NULL DEFAULT '',
  `usos` INT NOT NULL DEFAULT 0,
  `ultimo_em` DATETIME DEFAULT NULL,
  `ativo` TINYINT(1) NOT NULL DEFAULT 1,
  `criado_em` DATETIME NOT NULL,
  `atualizado_em` DATETIME NOT NULL,
  `criado_por` VARCHAR(20) NOT NULL DEFAULT '',
  `atualizado_por` VARCHAR(20) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ar_mot_loja_tel` (`loja_id`, `telefone`),
  KEY `idx_ar_mot_telefone` (`telefone`),
  KEY `idx_ar_mot_placa` (`placa`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ar_conferente` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `loja_id` VARCHAR(14) NOT NULL,
  `nome` VARCHAR(80) NOT NULL,
  `ativo` TINYINT(1) NOT NULL DEFAULT 1,
  `ordem_exibicao` INT NOT NULL DEFAULT 0,
  `criado_em` DATETIME NOT NULL,
  `atualizado_em` DATETIME NOT NULL,
  `criado_por` VARCHAR(20) NOT NULL DEFAULT '',
  `atualizado_por` VARCHAR(20) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ar_conf_loja_nome` (`loja_id`, `nome`),
  KEY `idx_ar_conf_loja` (`loja_id`, `ativo`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ar_usuario_funcao` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `loja_id` VARCHAR(14) NOT NULL,
  `usuario_id` VARCHAR(20) NOT NULL,
  `funcao` VARCHAR(20) NOT NULL,
  `criado_em` DATETIME NOT NULL,
  `atualizado_em` DATETIME NOT NULL,
  `criado_por` VARCHAR(20) NOT NULL DEFAULT '',
  `atualizado_por` VARCHAR(20) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ar_uf_loja_user` (`loja_id`, `usuario_id`),
  KEY `idx_ar_uf_funcao` (`loja_id`, `funcao`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ar_agenda` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `loja_id` VARCHAR(14) NOT NULL,
  `fornecedor_cnpj` VARCHAR(14) NOT NULL DEFAULT '',
  `fornecedor_nome` VARCHAR(120) NOT NULL DEFAULT '',
  `hora` TIME NOT NULL,
  `dias_semana` VARCHAR(32) NOT NULL DEFAULT '',
  `data_unica` DATE DEFAULT NULL,
  `observacao` VARCHAR(500) NOT NULL DEFAULT '',
  `ativo` TINYINT(1) NOT NULL DEFAULT 1,
  `criado_em` DATETIME NOT NULL,
  `atualizado_em` DATETIME NOT NULL,
  `criado_por` VARCHAR(20) NOT NULL DEFAULT '',
  `atualizado_por` VARCHAR(20) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  KEY `idx_ar_agenda_loja` (`loja_id`, `ativo`),
  KEY `idx_ar_agenda_forn` (`loja_id`, `fornecedor_cnpj`),
  KEY `idx_ar_agenda_data` (`loja_id`, `data_unica`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ar_carga` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `loja_id` VARCHAR(14) NOT NULL,
  `doca_id` INT NOT NULL DEFAULT 1,
  `data_ref` DATE NOT NULL,
  `ordem` INT NOT NULL,
  `status` VARCHAR(20) NOT NULL,
  `tipo_carga` CHAR(1) NOT NULL DEFAULT 'S',
  `motorista_nome` VARCHAR(120) NOT NULL DEFAULT '',
  `telefone` VARCHAR(15) NOT NULL DEFAULT '',
  `placa` VARCHAR(8) NOT NULL DEFAULT '',
  `transportadora` VARCHAR(120) NOT NULL DEFAULT '',
  `fornecedor_nome` VARCHAR(120) NOT NULL DEFAULT '',
  `fornecedor_cnpj` VARCHAR(14) NOT NULL DEFAULT '',
  `vol_nf` INT NOT NULL DEFAULT 0,
  `vol_rec` INT DEFAULT NULL,
  `chegada_em` DATETIME DEFAULT NULL,
  `agenda_id` BIGINT UNSIGNED DEFAULT NULL,
  `agendado_para` DATETIME DEFAULT NULL,
  `prioridade` TINYINT(1) NOT NULL DEFAULT 0,
  `justificativa_prioridade` VARCHAR(500) NOT NULL DEFAULT '',
  `prioridade_em` DATETIME DEFAULT NULL,
  `chamada_em` DATETIME DEFAULT NULL,
  `chamadas` INT NOT NULL DEFAULT 0,
  `whatsapp_em` DATETIME DEFAULT NULL,
  `inicio_em` DATETIME DEFAULT NULL,
  `fim_em` DATETIME DEFAULT NULL,
  `conferentes` VARCHAR(255) NOT NULL DEFAULT '',
  `divergencia` TINYINT(1) NOT NULL DEFAULT 0,
  `div_tipos` VARCHAR(255) NOT NULL DEFAULT '',
  `div_obs` TEXT,
  `fotos` TEXT,
  `motivo_recusa` VARCHAR(500) NOT NULL DEFAULT '',
  `checkin_em` DATETIME DEFAULT NULL,
  `sefaz_pendente` TINYINT(1) NOT NULL DEFAULT 0,
  `pedido_id` VARCHAR(40) DEFAULT NULL,
  `dia_encerrado` TINYINT(1) NOT NULL DEFAULT 0,
  `criado_em` DATETIME NOT NULL,
  `atualizado_em` DATETIME NOT NULL,
  `criado_por` VARCHAR(20) NOT NULL DEFAULT '',
  `atualizado_por` VARCHAR(20) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ar_carga_ordem_dia` (`loja_id`, `data_ref`, `ordem`),
  KEY `idx_ar_carga_status` (`loja_id`, `data_ref`, `status`),
  KEY `idx_ar_carga_chegada` (`loja_id`, `chegada_em`),
  KEY `idx_ar_carga_placa` (`placa`),
  KEY `idx_ar_carga_telefone` (`telefone`),
  KEY `idx_ar_carga_forn` (`fornecedor_cnpj`),
  KEY `idx_ar_carga_agenda` (`agenda_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ar_carga_nf` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `loja_id` VARCHAR(14) NOT NULL,
  `carga_id` BIGINT UNSIGNED NOT NULL,
  `chave` CHAR(44) NOT NULL,
  `numero` VARCHAR(12) NOT NULL DEFAULT '',
  `serie` VARCHAR(5) NOT NULL DEFAULT '',
  `cnpj` VARCHAR(14) NOT NULL DEFAULT '',
  `volumes` INT NOT NULL DEFAULT 0,
  `valor_nf` DECIMAL(15,2) DEFAULT NULL,
  `pedido_id` VARCHAR(40) DEFAULT NULL,
  `sefaz_situacao` VARCHAR(20) DEFAULT NULL,
  `sefaz_label` VARCHAR(80) DEFAULT NULL,
  `criado_em` DATETIME NOT NULL,
  `atualizado_em` DATETIME NOT NULL,
  `criado_por` VARCHAR(20) NOT NULL DEFAULT '',
  `atualizado_por` VARCHAR(20) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ar_carga_nf_chave` (`chave`),
  KEY `idx_ar_carga_nf_carga` (`carga_id`),
  KEY `idx_ar_carga_nf_loja` (`loja_id`),
  KEY `idx_ar_carga_nf_cnpj` (`cnpj`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ar_carga_log` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `loja_id` VARCHAR(14) NOT NULL,
  `carga_id` BIGINT UNSIGNED NOT NULL,
  `acao` VARCHAR(80) NOT NULL,
  `detalhe` VARCHAR(500) NOT NULL DEFAULT '',
  `usuario_id` VARCHAR(20) NOT NULL DEFAULT '',
  `em` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_ar_clog_carga` (`carga_id`, `em`),
  KEY `idx_ar_clog_loja_em` (`loja_id`, `em`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
