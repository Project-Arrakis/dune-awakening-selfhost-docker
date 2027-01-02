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

### After a restore that brings a copy back

The backup holds the database, not the number of copies you have saved. If the
restored database has more copies than that number, for example because you
removed a sietch after the backup, all of them stay: no server start removes
them. The restore says so and prints the command that uses all of them again:

```bash
dune sietches set-max Survival_1 2 && dune sietches set-active Survival_1 2
dune deepdesert layout set 2
```

Until you run it, the saved number stays the lower one, so a start does not
necessarily run the copy that came back. For the Deep Desert use the command: the
Maps page counts the instances in the database and sees nothing to change. To
remove the copy again, lower the number again. You are asked as the first time.

If the restore cannot compare the two numbers, for example because a saved one is
not a number or the settings file cannot be read, it does not start the server and
says what to correct and to run first.

## Before a copy is removed

This is about a smaller Deep Desert layout, turning the dual Deep Desert off, and
fewer active sietches. The Polar Sink is not affected: fewer worlds there only
stops them, and no copy is deleted.

1. **Look.** Nobody may be online there. For the Deep Desert all instances have
   to be empty, for sietches those that would go; a player who left a sietch
   counts for about five minutes more. Then it lists what players have in every
   copy that would go, as kinds and numbers. No names are shown.
2. **Ask.** If players have something there, or if that could not be read, you
   are asked. If they have nothing there, no extra question comes.
3. **Back up.** One database backup for the whole action, read back before
   anything is changed, stopped or restarted. It shows the backup's name and how
   to restore it. If the backup fails, cannot be read back or misses something
   that is in the copy, nothing is removed. No option skips it.
4. **Look again.** If a player went there, a copy or something in it was added
   since you were asked, or something can be read now and could not before,
   nothing is removed and you can start again. Things
   that are gone in the meantime do not matter. On a busy sietch this can happen
   more than once: remove it when fewer players are there.
5. **Remove**, and say what stayed in the database.

When a removal is refused, cancelled or stops before step 5, it says why and that
nothing was removed. The number of copies stays as it was, also when the database
goes away in the middle, and the next server start removes nothing. A stop that no
program notices, such as a power cut, can leave the lower number. The copies stay
then too, and the log of the next start names the command that removes them.

With two or more copies to remove, one server can stop and the next one refuse.
Then no copy is removed either, and the message names the servers that are
stopped already, with the command that starts them again. Characters who were last
in a stopped copy can belong to the first sietch or the first Deep Desert instance
from then on, and a Deep Desert that was Always On can be Dynamic now; the message
says both.

A server that crashed can leave its number of players behind, so that "try again
later" never comes true. When its container is there but does not run, the message
names the command that clears the number: `dune despawn <partition> --force`. That
command does not look at players, so use it only while that server is not running.

If a player goes into the Deep Desert right after the instances were removed, the
rest of the layout change waits. The message says so, with the command that
finishes it.

The backup takes about 5 seconds for a database of 570 MB, longer for larger
ones, and reading it back adds a little. The backup stays until you delete it
with `dune db delete`.

What players had there is not deleted. It stays in the database, but nobody can
reach it while the copy is gone. That is meant for buildings, vehicles and other
things. Characters are not deleted either: when a running sietch is removed, its
characters are pointed to the first sietch. What the game does with a character
who was last in a removed copy, and what players find when the same copy is added
again, has not been checked.

### Without a question

Where nobody can be asked, for example in a script, the removal stops with a
non-zero exit code when there is something to lose. `--yes` and `--force` do not
count for this. The message shows the option that does:

```bash
dune deepdesert layout set 1 --yes --abandon-player-things=1:13
```

`1:13` means copy 1 with 13 things. More than 13 stops it again, fewer is fine.
Several copies are separated by commas: `1:13,2:4`. `1:unread` confirms a copy
whose things could not be read, and counts only while they still cannot be read.

Do not write this option into a script that runs again and again. It confirms one
list that somebody has looked at, and an old number can cover things that came
later.

### In the Console

The Maps page shows the same list before it saves, and how many players are
online there. While somebody is, it offers only another check, and names the
command to use when a crashed server left that number behind. To go on, tick that
players lose access to what is listed. The page sends the numbers you saw, not the things
themselves: if one thing is gone and another one was added between your look and
the save, that is not noticed. What is added after the save has started is.

While it runs, the page says whether the backup or the removal is running. When
it is done, it shows the backup's name; you can restore it on the Backups page.
If nothing was removed, the reason stays on the page until you dismiss it.

While the Console is being updated, the page can be newer than the server's
scripts. Then it cannot look, and it blocks the removal until the update is done.
Adding copies and all other settings work as before.

### During a server start

A server start never waits for a person. It removes only copies whose removal a
person has confirmed for later, with the database running. Every other copy beyond
the saved number stays, and the log names the command that shows what is there and
removes it. That is so for

- a lower number that a start itself saves, for example from the Deep Desert layout
  file;
- a number saved by a version before this one, because that version did not ask;
- a copy that was added after the confirmation, for example by a higher maximum, or
  that came back.

Copies go together or not at all: one that was not confirmed keeps the others too.
A restore ends every confirmation that was waiting.

If copies have to be removed during a start, a backup is made first and the log
gets one line per copy with the copy, the kinds and numbers of what may belong to
players, and the backup's name. If the backup fails or misses something that is in
the copy, a player is online there, or anything else stops it, the copy stays, the
start goes on, and the log says why. The next start tries again. A start that
removes nothing makes no backup. When what players have in the copy
cannot be read during a start, the log says so, the backup is checked only as a
whole, and the copy goes.

`--defer-start` and `dune sietches set-max` only save a lower number. You are
asked then, and the sietches go at a later start or reconcile, after a backup.
What players add to such a copy until then goes with it, and is not counted in what
you confirmed. It is in the backup and in the log of that start.
The instances of a Dynamic Deep Desert do not go at a start: lower the layout with
`dune deepdesert layout set`.

While the database is stopped, nobody can be shown what is there. A number that you
save then can add copies at the next start, but no start removes a copy because of
it, however often you run the command. Run it again when the database runs. Copies
whose removal you had confirmed for later before that still go at the next start,
unless another one has been added.

### Before you go back to an earlier version

An earlier version removes the copies beyond the saved number at its next start,
without a question and without a backup. That includes copies that stay here because
nobody has confirmed their removal. So before you go back, make a backup with
`dune db backup`, and raise the number when you want to keep them. Raising it also
withdraws a removal that you confirmed for later. Otherwise that confirmation is
still there when you update again.

```bash
dune sietches set-max Survival_1 2 && dune sietches set-active Survival_1 2
dune deepdesert layout set 2
```

Never restore a backup with an earlier version when it holds more copies than the
saved number: that version removes the restored copies at the start that follows.
Restore first, raise the number, and go back then.

## Related

- [World model](../architecture/WORLD-MODEL.md): maps, copies and the names each
  table uses.
- [Operator guide](../operator-guide.md)
