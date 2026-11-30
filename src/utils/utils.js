if (process.env.FARMING_SIMULATOR_BOT_DISABLE_CERTIFICATE_VERIFICATION === 'true') {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = 0;
}

const _ = require('lodash');
const convert = require('xml-js');
const fetch = require('fetch-retry')(global.fetch);

const retries = Math.max(parseInt(process.env.FARMING_SIMULATOR_BOT_FETCH_RETRIES, 10), 1) || 5;
const retryDelay = Math.max(parseInt(
  process.env.FARMING_SIMULATOR_BOT_FETCH_RETRY_DELAY_MS,
  10,
), 1) || 2000;

const toNumberOrNull = (value) => {
  const number = parseInt(value, 10);
  return Number.isNaN(number) ? null : number;
};

const utils = {
  getDefaultDatabase: () => (_.cloneDeep({
    server: {
      game: '',
      version: '',
      name: '',
      mapName: '',
      online: false,
      unreachable: false,
    },
    mods: {},
    slots: {
      players: {},
      numUsed: 0,
      capacity: 0,
    },
    careerSavegame: {
      money: 0,
      playTime: 0,
    },
  })),

  getTimestamp: () => `<t:${Math.floor(new Date().getTime() / 1000)}>`,

  formatPlayers: (players) => {
    const formatter = new Intl.ListFormat('da', { style: 'long', type: 'conjunction' });
    return formatter.format(Object.keys(players)
      .sort((playerA, playerB) => playerA.toLowerCase().localeCompare(playerB.toLowerCase())));
  },

  formatMinutes: (minutes) => {
    const total = Math.max(Math.floor(Number(minutes) || 0), 0);
    const remainingDays = Math.floor(total / 1440);
    const remainingHours = Math.floor((total % 1440) / 60);
    const remainingMinutes = total % 60;

    let string = '';
    if (remainingDays > 0) {
      string += `${remainingDays} ${remainingDays !== 1 ? 'dage' : 'dag'}, `;
    }
    if (remainingDays > 0 || remainingHours > 0) {
      string += `${remainingHours} ${remainingHours !== 1 ? 'timer' : 'time'} og `;
    }
    return `${string}${remainingMinutes} ${remainingMinutes !== 1 ? 'minutter' : 'minut'}`;
  },

  getDataFromAPI: () => {
    const get = (url) => fetch(url, {
      retries,
      retryDelay,
      body: null,
      method: 'GET',
    }).then((response) => {
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} fra ${String(url).replace(/code=[^&]*/, 'code=***')}`);
      }
      return response.text();
    });

    return Promise.all([
      get(process.env.FARMING_SIMULATOR_BOT_URL_SERVER_STATS),
      // savegame-feedet er valgfrit: fejler det, bruger vi stadig serverstatus
      get(process.env.FARMING_SIMULATOR_BOT_URL_CAREER_SAVEGAME).catch((e) => {
        console.error('Savegame-feed fejlede:', e.message);
        return null;
      }),
    ]).then(([serverStatsXml, careerSavegameXml]) => {
      const toJson = (xml) => JSON.parse(convert.xml2json(xml, { compact: true }));
      let careerSavegame = {};
      if (careerSavegameXml) {
        try {
          careerSavegame = toJson(careerSavegameXml);
        } catch (e) {
          console.error('Savegame-feed kunne ikke læses:', e.message);
        }
      }
      return { serverStats: toJson(serverStatsXml), careerSavegame };
    });
  },

  parseData: ({ serverStats, careerSavegame: savegame }, previousPlayers, previousServer) => {
    if (!serverStats || !serverStats?.Server?._attributes || !savegame) {
      return null;
    }

    const prev = previousServer || {};
    const server = {
      game: serverStats.Server._attributes.game || prev.game || '',
      version: serverStats.Server._attributes.version || prev.version || '',
      name: serverStats.Server._attributes.name || prev.name || '',
      mapName: serverStats.Server._attributes.mapName || prev.mapName || '',
      online: true,
      unreachable: false,
    };

    const toArray = (value) => {
      if (value === undefined || value === null) {
        return [];
      }
      return Array.isArray(value) ? value : [value];
    };

    let mods = {};
    if (serverStats.Server?.Mods?.Mod !== undefined) {
      mods = toArray(serverStats.Server.Mods.Mod).map((mod) => {
        const attrs = mod._attributes || {};
        return {
          hash: attrs.hash || `${attrs.name || ''}@${attrs.version || ''}`,
          text: mod._text || attrs.name || '',
          name: attrs.name || '',
          version: attrs.version || '',
          author: attrs.author || '',
        };
      })
        .reduce((obj, item) => Object.assign(obj, { [item.hash]: item }), {});
    }

    const now = new Date().getTime();
    const playersArray = toArray(serverStats.Server?.Slots?.Player)
      .filter((player) => Object.prototype.hasOwnProperty.call(player, '_text'))
      .map((player) => player._text)
      .sort();
    const players = playersArray.map((player) => ({
      name: player,
      firstSeen: (previousPlayers || {})[player]?.firstSeen || now,
    }))
      .reduce((obj, player) => Object.assign(obj, { [player.name]: player }), {});
    const slotAttrs = serverStats.Server?.Slots?._attributes || {};
    const numUsed = parseInt(slotAttrs.numUsed, 10) || playersArray.length;
    const capacity = parseInt(slotAttrs.capacity, 10) || 0;

    const slots = {
      numUsed,
      capacity,
      players,
    };

    const careerSavegame = {
      // null hvis feedet ikke indeholder feltet (fx ændret format i FS25)
      money: toNumberOrNull(savegame.careerSavegame?.statistics?.money?._text),
      playTime: toNumberOrNull(savegame.careerSavegame?.statistics?.playTime?._text),
    };

    return {
      server,
      mods,
      slots,
      careerSavegame,
    };
  },

  getModString(newData, previousMods, dlc) {
    const characterLimit = (dlc ? 300 : 1200);
    const modType = (dlc ? 'DLC' : 'mod');
    const emoji = (dlc ? ':cd:' : ':joystick:');

    const filteredNew = Object.fromEntries(Object.entries(newData.mods)
      .filter(([, { name: modName }]) => (dlc ? modName.startsWith('pdlc_') : !modName.startsWith('pdlc_'))));
    const filteredPrevious = Object.fromEntries(Object.entries(previousMods)
      .filter(([, { name: modName }]) => (dlc ? modName.startsWith('pdlc_') : !modName.startsWith('pdlc_'))));

    let string = '';

    const newMods = [];
    const updatedMods = [];
    Object.values(filteredNew)
      .sort((modA, modB) => modA.text.toLowerCase().localeCompare(modB.text.toLowerCase()))
      .forEach((mod) => {
        if (!Object.prototype.hasOwnProperty.call(filteredPrevious, mod.hash)) {
          if (Object.values(filteredPrevious).map(({ name: modName }) => modName)
            .includes(mod.name)) {
            updatedMods.push(mod);
          } else {
            newMods.push(mod);
          }
        }
      });
    const removedMods = [];
    Object.values(filteredPrevious)
      .sort((modA, modB) => modA.text.toLowerCase().localeCompare(modB.text.toLowerCase()))
      .forEach((mod) => {
        if (!Object.prototype.hasOwnProperty.call(filteredNew, mod.hash)) {
          if (!Object.values(updatedMods).map(({ name: modName }) => modName).includes(mod.name)) {
            removedMods.push(mod);
          }
        }
      });

    let tempModsString = '';
    if (newMods.length > 0) {
      tempModsString += `${emoji} Serveren har **${newMods.length}** nye ${modType}${newMods.length !== 1 ? 's' : ''}:\n`;
      newMods.forEach(({
        hash, text, version: modVersion, author,
      }) => {
        tempModsString += `    :star2: **${text} ${modVersion}** af ${author} (\`${hash}\`)\n`;
      });
    }

    if (updatedMods.length > 0) {
      tempModsString += `${emoji} Serveren har **${updatedMods.length}** ${updatedMods.length !== 1 ? 'opdaterede' : 'opdateret'} ${modType}${updatedMods.length !== 1 ? 's' : ''}:\n`;
      updatedMods.forEach(({
        hash, text, version: modVersion, author,
      }) => {
        tempModsString += `    :star: **${text} ${modVersion}** af ${author} (\`${hash}\`)\n`;
      });
    }

    if (removedMods.length > 0) {
      tempModsString += `${emoji} Serveren har fået **${removedMods.length}** ${modType}${removedMods.length !== 1 ? 's' : ''} fjernet:\n`;
      removedMods.forEach(({
        hash, text, version: modVersion, author,
      }) => {
        tempModsString += `    :x: **${text} ${modVersion}** af ${author} (\`${hash}\`)\n`;
      });
    }

    if (tempModsString.length > 0) {
      if (tempModsString.length <= characterLimit) {
        string += tempModsString;
      } else {
        if (newMods.length > 0) {
          string += `${emoji} Serveren har **${newMods.length}** nye ${modType}${newMods.length !== 1 ? 's' : ''}.\n`;
        }
        if (updatedMods.length > 0) {
          string += `${emoji} Serveren har **${updatedMods.length}** ${updatedMods.length !== 1 ? 'opdaterede' : 'opdateret'} ${modType}${updatedMods.length !== 1 ? 's' : ''}.\n`;
        }
        if (removedMods.length > 0) {
          string += `${emoji} Serveren har fået **${removedMods.length}** ${modType}${removedMods.length !== 1 ? 's' : ''} fjernet.\n`;
        }
      }
    }

    return string;
  },
};

module.exports = utils;
