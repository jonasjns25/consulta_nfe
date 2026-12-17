-- Check-in de pendência de dia anterior (confirma presença no primeiro horário)
ALTER TABLE `ar_carga`
  ADD COLUMN `checkin_em` DATETIME DEFAULT NULL AFTER `motivo_recusa`;
