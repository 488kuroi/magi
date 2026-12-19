-- What the model list was read with: the agent version and a stamp of its key file (modification time and size, never the key).
-- A different stamp means the version or the key changed, and MAGI lists the models again on its own (null = never listed with a known stamp).
alter table agents add column models_for text;
