# What a deleted map copy leaves in the database

**Status:** Current | **Last Updated:** January 2027

Some maps can run more than once on the same server: a second or third Deep
Desert, or several sietches (copies of the Hagga Basin). When you remove such a
copy, the server deletes its entry in the list of maps. Other data of that copy
stays in the game database. `dune db leftovers` shows it and can delete the part
that is safe to delete.

The database numbers the copies of a map from 0. Copy 0 is the first one, copy 1
the second. The Deep Desert layout page counts from 1, so its instance 2 is copy
1 here.

## Look

```bash
dune db leftovers
```

This only reads. It lists every copy that was deleted and what is left of it:

| What | Cleaned with `--apply`? | Why |
|---|---|---|
| Spice and flour sand fields | Yes | No player owns them. For the Deep Desert this project already deletes all of them after a Coriolis storm when the game's own wipe is turned off. For other maps nobody has checked that the game makes new ones. |
| Spawn points | No, only counted | The game can make a missing one again, but it has not been checked whether something else still refers to the old ones. |
| Characters and their data records, vehicles, buildings, placed objects, map markers, other things | No, only counted | They may belong to players. No names or ids are shown. |
| Travel records, respawn places, history | No, not counted | They can name a deleted copy and are never touched. |

A copy that is only stopped still exists. It is not listed, and nothing of it is
touched. A map or copy number that cannot be matched to your list of maps is
shown under "Not known" and never cleaned.

## Clean

```bash
dune db leftovers --apply
```

It shows the same list and asks before it deletes. Add `--yes` to skip the
question. To clean one map or one copy only:

```bash
dune db leftovers --apply --map DeepDesert_1 --copy 1
```

What happens:

1. It checks that no server of a deleted copy still runs.
2. It makes a database backup and reads the whole file back.
3. It deletes the fields in one step. If a copy or a field changed since you saw
   the list, or anything goes wrong, the database undoes the step and nothing is
   deleted.

No server is stopped or restarted, and none needs to be. You can run it again at
any time. Ctrl-C is ignored during the delete itself, so that you always see the
result. If you start it twice at once, the second run waits and then says that
the fields are already gone, or that the database is busy. If the terminal or the
ssh session closes during the delete, the database either finishes it or changes
nothing: run `dune db leftovers` again to see which.

**Disk space:** every applied run leaves a full database backup. Nothing removes
it automatically; delete it with `dune db delete` when you no longer need it.
While the backup is checked, its size is needed a second time for a short while.

It refuses, with the reason and a non-zero exit code, when:

- the database or Docker does not answer, or the list of maps is empty;
- a game server that belongs to no existing copy still runs (stop it first);
- a database restore is running;
- the backup fails or cannot be read back;
- the fields cannot be read, so it is not known whether there is something to clean;
- the database is busy, or the delete takes longer than 4 seconds (try again in a
  minute, or when fewer players are online);
- your version of the game database does not fit what the command knows.

If the connection is lost during the delete, the command says that the result is
not certain. Run `dune db leftovers` to see what is there.

## Go back

The command prints the path of its backup. In the Console the backup is listed as
a Restore Safety Backup. To restore it:

```bash
dune db restore runtime/backups/db/<name>.backup
```

A restore brings back the **whole** database, not only the fields. Everything
players did after the backup is lost. See
[database backups](../console/database-backups.md).

## When you remove a copy

Removing a Deep Desert or a sietch also prints what players have in that copy,
and afterwards what stayed in the database. **This informs you. It is not a
safeguard.** In the Console, and for sietches everywhere, the text comes after
you confirmed, when the removal has already started. Only on the command line,
`dune deepdesert layout set` without `--yes` and `dune deepdesert dual disable`
without `--yes` and `--force` show it before they ask. The removal does not
refuse because of player things, and it does not clean by itself.

If something could not be read, the text says so.

## Related

- [World model](../architecture/WORLD-MODEL.md): maps, copies and the names each
  table uses.
- [Operator guide](../operator-guide.md)
