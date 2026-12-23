import type { ServerSettings } from '@campfire/schema';
import type { AiSwitchSettings } from '../../src/modules/settings/ai-switch';

/** SettingsService double for the server-wide AI switch; mutate `aiSwitch.on` to flip it mid-test. */
export function aiSwitchSettings(aiSwitch: { on: boolean } = { on: true }): AiSwitchSettings {
  return { getAll: async () => ({ experimentalAiDm: aiSwitch.on }) as ServerSettings };
}
