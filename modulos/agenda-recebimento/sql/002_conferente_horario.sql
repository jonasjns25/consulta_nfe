-- Horários de trabalho e intervalo de almoço dos conferentes
ALTER TABLE `ar_conferente`
  ADD COLUMN `turno_inicio` TIME NULL DEFAULT '08:00:00' AFTER `ordem_exibicao`,
  ADD COLUMN `turno_fim` TIME NULL DEFAULT '18:00:00' AFTER `turno_inicio`,
  ADD COLUMN `almoco_inicio` TIME NULL DEFAULT '12:00:00' AFTER `turno_fim`,
  ADD COLUMN `almoco_fim` TIME NULL DEFAULT '13:00:00' AFTER `almoco_inicio`;
