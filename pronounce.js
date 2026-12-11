// Textos das funções de pronúncia: idioma reconhecido e repetir a frase devagar.
// Ficam separados de i18n.js para não mexer na lista principal de textos.
import { getUiLang, LANGS } from './i18n.js';

const P = {
  'pt-BR': { slow: 'Repetir a frase devagar', slowSpeed: 'Velocidade da repetição lenta', detected: 'Idioma reconhecido', voiceWord: 'voz', noVoiceLang: 'sem voz deste idioma no aparelho', slowHint: 'O botão com a seta circular repete a frase atual devagar. Toque de novo para ouvir outra vez.' },
  'es-ES': { slow: 'Repetir la frase despacio', slowSpeed: 'Velocidad de la repetición lenta', detected: 'Idioma detectado', voiceWord: 'voz', noVoiceLang: 'no hay voz de este idioma en el dispositivo', slowHint: 'El botón de la flecha circular repite la frase actual despacio. Tócalo otra vez para oírla de nuevo.' },
  'en-US': { slow: 'Repeat the sentence slowly', slowSpeed: 'Slow repeat speed', detected: 'Language detected', voiceWord: 'voice', noVoiceLang: 'no voice for this language on the device', slowHint: 'The circular arrow button repeats the current sentence slowly. Tap it again to hear it once more.' },
  'fr-FR': { slow: 'Répéter la phrase lentement', slowSpeed: 'Vitesse de la répétition lente', detected: 'Langue reconnue', voiceWord: 'voix', noVoiceLang: "pas de voix pour cette langue sur l'appareil", slowHint: 'Le bouton à flèche circulaire répète lentement la phrase en cours. Touchez-le encore pour la réentendre.' },
  'it-IT': { slow: 'Ripeti la frase lentamente', slowSpeed: 'Velocità della ripetizione lenta', detected: 'Lingua riconosciuta', voiceWord: 'voce', noVoiceLang: 'nessuna voce di questa lingua sul dispositivo', slowHint: 'Il pulsante con la freccia circolare ripete lentamente la frase attuale. Toccalo di nuovo per riascoltarla.' },
};

export function pt(key) {
  return (P[getUiLang()] || P['pt-BR'])[key] ?? P['pt-BR'][key] ?? key;
}

export const langName = (code) => LANGS.find(l => l.code === code)?.name || code;

// Velocidades oferecidas para a repetição lenta (valor absoluto, não relativo à velocidade normal).
export const SLOW_RATES = [0.5, 0.6, 0.7, 0.8];
