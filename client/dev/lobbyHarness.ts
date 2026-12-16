// Removable standalone harness for the online lobby UI (never part of the game bundle).
// Usage: /client/dev/lobbyHarness.html?scenario=lobby-host&room=K7M2QX
import '@fontsource/zcool-kuaile/index.css';
import '@fontsource/fredoka/latin-500.css';
import '@fontsource/fredoka/latin-600.css';
import '@fontsource/fredoka/latin-700.css';
import { LobbyUI } from '../lobby/LobbyUI';
import { ScriptedLobbyController } from './ScriptedLobbyController';

const params = new URLSearchParams(window.location.search);
const scenario = params.get('scenario') ?? 'fresh';
const container = document.getElementById('harness') as HTMLElement;
const controller = new ScriptedLobbyController(scenario);

let exited = false;
const ui = new LobbyUI({
  controller,
  container,
  onExit: () => {
    exited = true;
  },
});

ui.show();

declare global {
  interface Window {
    __lobbyHarness?: {
      controller: ScriptedLobbyController;
      ui: LobbyUI;
      hasExited: () => boolean;
    };
  }
}

window.__lobbyHarness = {
  controller,
  ui,
  hasExited: () => exited,
};
