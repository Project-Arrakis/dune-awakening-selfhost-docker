# Console actions that write: the inventory and the rules (#1581)

Every function in `console/web/src/api/*.ts` that sends a POST, PUT, PATCH or DELETE is listed in the table below with the
class of action it is and whether the panels that call it have been checked against the rule for that class. A test
(`console/web/src/api/mutationInventory.test.ts`) fails when a client function that writes is missing from the table, or
when the table lists one that no longer exists, so a new action cannot be added without deciding which class it is.

This is the first slice of #1581 (the audit of reset-on-success, keep-on-error and stale state). It is the inventory and
the guard. It is **not** the audit of the panels, and it does not add the shared form helper: every row is `unaudited`
until a panel has been read against its rule and marked `follows the rule` or `gap` (with a note and an issue).

## The rule per class

| Class | After success | After failure | When the selected player, base, vehicle or item changes |
|---|---|---|---|
| one-off (give, grant, add, fill, send, spawn, repair, unlock) | Reset every field to its default. | Keep every value so the user can retry or fix it. | Reset the dependent fields (quantity, grade, amount) and drop drafts that belong to the previous target. |
| settings (save, set, update, configure, enable) | Keep the saved values and show them as saved. | Keep the edits. | Drop drafts that belong to the previous target; warn on leaving with unsaved changes. |
| destructive (delete, remove, reset, restore, kick, ban, stop, clean) | Reset the form. | Keep the values. | Confirmation names the target and the count; ask again for an unusual quantity. |
| other (probes, previews, tests, exports, queries, checks) | Nothing to reset. | Show the error. | Not applicable. |

Every class: the action button is disabled while the request is pending (no double submit), the error says what failed,
and no success message is shown for a partial result without the details. Filters, search and view options are not
actions: they persist on purpose and are never sent with an action.

The class in the table is a first guess from the function name. Change it, with a note, when the real behaviour of the
action differs.

## How to add an action

1. Add the client function.
2. Add its row to the table below (`module.function`, class, status `unaudited`, `follows the rule` or `gap`).
3. Run `npm test` in `console/web`: `mutationInventory.test.ts` names any function that is missing.

## Slices of #1581 already open

Admin Tools double send and Broadcast and Map Chat reset (#1594), the Care Package manual grant target (#1597) and the SQL
console one-query-at-a-time guard (#1598), on top of the give-form reset (#1580, #1593). Still to do under #1581: read the
panels against the rules above and mark each row, add the shared action-form hook, and the one-test-per-class suite.

## Inventory

| Function | Class | Status |
|---|---|---|
| `addons.approve` | one-off | unaudited |
| `addons.bridge` | other | unaudited |
| `addons.disable` | destructive | unaudited |
| `addons.enable` | settings | unaudited |
| `addons.installCommunity` | one-off | unaudited |
| `addons.preview` | other | unaudited |
| `addons.remove` | destructive | unaudited |
| `addons.rollback` | destructive | unaudited |
| `addons.setEnabled` | settings | unaudited |
| `addons.updateCommunity` | settings | unaudited |
| `addons.upload` | one-off | unaudited |
| `admin.broadcast` | one-off | unaudited |
| `admin.cancelPlayerLoginMessage` | destructive | unaudited |
| `admin.clearHistory` | destructive | unaudited |
| `admin.deleteMapChatSchedule` | destructive | unaudited |
| `admin.kickAllOnline` | destructive | unaudited |
| `admin.mapChat` | one-off | unaudited |
| `admin.queuePlayerLoginMessage` | one-off | unaudited |
| `admin.restoreCharacterTransferSettings` | destructive | unaudited |
| `admin.restoreMessageOfTheDay` | destructive | unaudited |
| `admin.restorePlayerAnnouncements` | destructive | unaudited |
| `admin.runMapChatSchedule` | settings | unaudited |
| `admin.saveCharacterTransferSettings` | settings | unaudited |
| `admin.saveLandsraadMilestonePreset` | destructive | unaudited |
| `admin.saveMapChatSchedule` | settings | unaudited |
| `admin.saveMessageOfTheDay` | settings | unaudited |
| `admin.savePlayerAnnouncements` | settings | unaudited |
| `admin.setLandsraadPlayerContribution` | settings | unaudited |
| `admin.setLandsraadRewardTier` | settings | unaudited |
| `admin.setLandsraadTaskGoal` | settings | unaudited |
| `admin.setLandsraadTermTaskGoals` | settings | unaudited |
| `apiKeys.create` | one-off | unaudited |
| `apiKeys.revoke` | destructive | unaudited |
| `apiKeys.update` | settings | unaudited |
| `backups.create` | one-off | unaudited |
| `backups.createSystem` | one-off | unaudited |
| `backups.createSystemWithSavedPassphrase` | settings | unaudited |
| `backups.delete` | destructive | unaudited |
| `backups.deleteAll` | destructive | unaudited |
| `backups.deleteSelected` | destructive | unaudited |
| `backups.deleteSystem` | destructive | unaudited |
| `backups.deleteSystemAll` | destructive | unaudited |
| `backups.deleteSystemSelected` | destructive | unaudited |
| `backups.importExternal` | one-off | unaudited |
| `backups.removeSystemPassphrase` | destructive | unaudited |
| `backups.restore` | destructive | unaudited |
| `backups.restoreSystem` | destructive | unaudited |
| `backups.saveAuto` | settings | unaudited |
| `backups.saveSystemAuto` | settings | unaudited |
| `backups.saveSystemPassphrase` | settings | unaudited |
| `baseBackups.importFile` | one-off | unaudited |
| `baseBackups.remove` | destructive | unaudited |
| `baseBackups.update` | settings | unaudited |
| `bases.addContainerItem` | one-off | unaudited |
| `bases.cancelQueuedChildAccess` | destructive | unaudited |
| `bases.cancelQueuedDelete` | destructive | unaudited |
| `bases.cancelQueuedRefill` | destructive | unaudited |
| `bases.cancelQueuedWaterRefill` | destructive | unaudited |
| `bases.deleteAllContainerItems` | destructive | unaudited |
| `bases.deleteBase` | destructive | unaudited |
| `bases.deleteContainerItem` | destructive | unaudited |
| `bases.deleteContainerItems` | destructive | unaudited |
| `bases.fillContainerItem` | one-off | unaudited |
| `bases.giveContainerItem` | one-off | unaudited |
| `bases.giveContainerItems` | one-off | unaudited |
| `bases.refillGenerators` | one-off | unaudited |
| `bases.refillWater` | one-off | unaudited |
| `bases.saveAutoRefillSettings` | settings | unaudited |
| `bases.setAutoRefill` | settings | unaudited |
| `bases.setAutoRefillWater` | settings | unaudited |
| `bases.setChildAccess` | settings | unaudited |
| `bases.setPermissions` | settings | unaudited |
| `bases.transferToSystemCustodian` | one-off | unaudited |
| `bases.updateLandClaim` | settings | unaudited |
| `carePackage.clearHistory` | destructive | unaudited |
| `carePackage.disable` | destructive | unaudited |
| `carePackage.enable` | settings | unaudited |
| `carePackage.grant` | one-off | unaudited |
| `carePackage.retry` | other | unaudited |
| `carePackage.saveConfig` | settings | unaudited |
| `chat.clear` | destructive | unaudited |
| `chat.save` | settings | unaudited |
| `database.changePassword` | settings | unaudited |
| `database.export` | other | unaudited |
| `database.query` | other | unaudited |
| `database.updateRow` | settings | unaudited |
| `discordAdapterSettings.disable` | destructive | unaudited |
| `discordAdapterSettings.enable` | settings | unaudited |
| `discordAdapterSettings.regenerateToken` | settings | unaudited |
| `discordAdapterSettings.restart` | destructive | unaudited |
| `discordAdapterSettings.saveOAuthConfig` | settings | unaudited |
| `discordAdapterSettings.saveOAuthSecret` | settings | unaudited |
| `discordAdapterSettings.setChoice` | settings | unaudited |
| `discordAdapterSettings.updateRoleIds` | settings | unaudited |
| `discordHostedBotApi.fetchRoles` | other | unaudited |
| `discordHostedBotApi.register` | settings | unaudited |
| `discordHostedBotApi.saveRoles` | settings | unaudited |
| `discordHostedBotApi.startAutoInvite` | one-off | unaudited |
| `encryptedApi.setEnabled` | settings | unaudited |
| `exchange.saveConfig` | settings | unaudited |
| `guilds.addMember` | one-off | unaudited |
| `guilds.demote` | destructive | unaudited |
| `guilds.disband` | destructive | unaudited |
| `guilds.promote` | one-off | unaudited |
| `guilds.removeMember` | destructive | unaudited |
| `liveMap.teleportPlayer` | one-off | unaudited |
| `maps.clearChoamPosition` | destructive | unaudited |
| `maps.despawn` | one-off | unaudited |
| `maps.installChoamTerminals` | one-off | unaudited |
| `maps.removeChoamTerminals` | destructive | unaudited |
| `maps.resetUserSettings` | destructive | unaudited |
| `maps.respawn` | one-off | unaudited |
| `maps.restartSietch` | destructive | unaudited |
| `maps.saveMapSettings` | settings | unaudited |
| `maps.saveRawUserSettings` | settings | unaudited |
| `maps.saveRuntimeSettings` | settings | unaudited |
| `maps.saveUserSettings` | settings | unaudited |
| `maps.setChoamPosition` | settings | unaudited |
| `maps.setMemory` | settings | unaudited |
| `maps.setMemoryBalancer` | settings | unaudited |
| `maps.setMemorySwap` | settings | unaudited |
| `maps.spawn` | one-off | unaudited |
| `maps.unsetMemory` | settings | unaudited |
| `maps.updateDeepdesert` | settings | unaudited |
| `maps.updateSietches` | settings | unaudited |
| `maps.updateSpicefield` | settings | unaudited |
| `marketBot.clearBuybackLog` | destructive | unaudited |
| `marketBot.probeBuyback` | other | unaudited |
| `marketBot.refreshBuybackLog` | one-off | unaudited |
| `marketBot.renamePlan` | settings | unaudited |
| `marketBot.runBuyback` | one-off | unaudited |
| `marketBot.runSeed` | destructive | unaudited |
| `marketBot.saveBuybackSchedule` | settings | unaudited |
| `marketBot.savePlanAs` | settings | unaudited |
| `marketBot.saveSeedSchedule` | settings | unaudited |
| `marketBot.saveSettings` | settings | unaudited |
| `marketBot.setActivePlan` | settings | unaudited |
| `marketBot.unseed` | destructive | unaudited |
| `marketBot.uploadPlanCsv` | one-off | unaudited |
| `marketBotItems.save` | settings | unaudited |
| `players.addCurrency` | one-off | unaudited |
| `players.addFactionReputation` | one-off | unaudited |
| `players.addIntel` | one-off | unaudited |
| `players.addSpecializationXp` | one-off | unaudited |
| `players.addXp` | one-off | unaudited |
| `players.augmentInventoryItem` | one-off | unaudited |
| `players.ban` | destructive | unaudited |
| `players.cleanInventory` | destructive | unaudited |
| `players.completeJourneyNode` | one-off | unaudited |
| `players.completeTutorial` | one-off | unaudited |
| `players.deleteInventoryItem` | destructive | unaudited |
| `players.giveItemId` | one-off | unaudited |
| `players.giveItems` | one-off | unaudited |
| `players.grantAllBuildingUnlocks` | one-off | unaudited |
| `players.grantAllSpecializationKeystones` | one-off | unaudited |
| `players.grantBuildingUnlock` | one-off | unaudited |
| `players.grantCustomizations` | one-off | unaudited |
| `players.grantMaxSpecialization` | one-off | unaudited |
| `players.kick` | destructive | unaudited |
| `players.recoverDeletedCharacter` | destructive | unaudited |
| `players.refillWater` | one-off | unaudited |
| `players.repairFactionReputation` | one-off | unaudited |
| `players.repairGear` | one-off | unaudited |
| `players.repairLandsraadQuests` | one-off | unaudited |
| `players.repairLoginQueue` | one-off | unaudited |
| `players.repairVehicleDecay` | one-off | unaudited |
| `players.resetAllSpecializationKeystones` | destructive | unaudited |
| `players.resetJourneyNode` | destructive | unaudited |
| `players.resetProgression` | destructive | unaudited |
| `players.resetSpecialization` | destructive | unaudited |
| `players.resetTutorial` | destructive | unaudited |
| `players.saveListSettings` | settings | unaudited |
| `players.setFaction` | settings | unaudited |
| `players.setSkillModule` | settings | unaudited |
| `players.setSkillPoints` | settings | unaudited |
| `players.spawnVehicle` | one-off | unaudited |
| `players.teleport` | one-off | unaudited |
| `players.unban` | destructive | unaudited |
| `players.unlockAllCraftingRecipes` | one-off | unaudited |
| `players.unlockAllResearchItems` | one-off | unaudited |
| `players.unlockCraftingRecipe` | one-off | unaudited |
| `players.unlockResearchGroup` | one-off | unaudited |
| `players.unlockResearchItem` | one-off | unaudited |
| `players.updateInventoryItem` | settings | unaudited |
| `realtimeAgent.install` | one-off | unaudited |
| `realtimeAgent.remove` | destructive | unaudited |
| `server.cancelRestartQueue` | destructive | unaudited |
| `server.checkIpChangeRestartNow` | destructive | unaudited |
| `server.cleanupDockerBuildCache` | destructive | unaudited |
| `server.cleanupDockerImages` | destructive | unaudited |
| `server.fixNetworkBinding` | settings | unaudited |
| `server.reloadConsole` | other | unaudited |
| `server.removeShutdownProtection` | destructive | unaudited |
| `server.restart` | destructive | unaudited |
| `server.restartQueueRestartNow` | destructive | unaudited |
| `server.restartService` | destructive | unaudited |
| `server.saveConfig` | settings | unaudited |
| `server.saveDockerCleanupSchedule` | destructive | unaudited |
| `server.saveFuncomToken` | settings | unaudited |
| `server.saveIpChangeRestart` | destructive | unaudited |
| `server.saveRestartQueue` | destructive | unaudited |
| `server.saveRestartSchedule` | destructive | unaudited |
| `server.saveShutdownProtection` | destructive | unaudited |
| `server.start` | one-off | unaudited |
| `server.stop` | destructive | unaudited |
| `serverTransfer.analyze` | other | unaudited |
| `serverTransfer.apply` | one-off | unaudited |
| `setup.init` | settings | unaudited |
| `setup.preflight` | other | unaudited |
| `setup.saveOAuthSecret` | settings | unaudited |
| `setup.saveToken` | settings | unaudited |
| `setup.writeConfig` | settings | unaudited |
| `setup.writeOAuthConfig` | settings | unaudited |
| `updates.applyGame` | one-off | unaudited |
| `updates.applyQa` | one-off | unaudited |
| `updates.applyStack` | one-off | unaudited |
| `updates.checkGame` | other | unaudited |
| `updates.checkStack` | other | unaudited |
| `updates.fixSteamcmd` | settings | unaudited |
| `updates.installAssets` | settings | unaudited |
| `updates.qaLogin` | settings | unaudited |
| `updates.qaLogout` | settings | unaudited |
| `updates.saveAutoGame` | settings | unaudited |
| `vehicles.cancelQueuedDelete` | destructive | unaudited |
| `vehicles.deleteAllStorageItems` | destructive | unaudited |
| `vehicles.deleteStorageItem` | destructive | unaudited |
| `vehicles.deleteStorageItems` | destructive | unaudited |
| `vehicles.deleteStoredVehicle` | destructive | unaudited |
| `vehicles.deleteVehicle` | destructive | unaudited |
| `vehicles.setPermissions` | settings | unaudited |
| `vehicles.transferToSystemCustodian` | one-off | unaudited |
| `webhooks.save` | settings | unaudited |
| `webhooks.test` | other | unaudited |
| `worldData.storageFillItem` | one-off | unaudited |
| `worldData.storageGiveItem` | one-off | unaudited |
