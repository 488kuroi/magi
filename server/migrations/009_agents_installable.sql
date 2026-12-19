-- Docker is the only runtime: every agent can be installed, so new rows are never saved as 'to install in Docker'.
-- Rows an earlier version saved with that status stay as they are: the check still allows it, and the Agents page shows them with Install.
alter table agents drop constraint if exists agents_status_check;
alter table agents add constraint agents_status_check check (status in ('installed', 'to install in Docker'));
