// Vue des raccourcis en fonction de la manette choisie (ROG Ally / Ally X, Xbox, PlayStation, Nintendo).
// Reflète en direct les réglages de l'utilisateur (inversion Select/Start, boutons de la console,
// raccourcis PS/Home, Mute/Capture, pavé tactile et combinaisons universelles).
import { t } from './i18n.js';
import { el, esc, icon, settings } from './core.js';
import { segmented } from './widgets.js';

export const CONTROLLER_TABS = [
  ['ally', 'ROG Ally / Ally X'],
  ['xbox', 'Xbox'],
  ['ps', 'PlayStation'],
  ['nintendo', 'Nintendo'],
];

const ACTION_LABELS = {
  gamebar: () => t('Ouvrir / fermer la Game Bar'),
  taskview: () => t('Multitâche (Vue des tâches)'),
  qam: () => t('Ouvrir l’accès rapide'),
  menu: () => t('Ouvrir le menu principal'),
  home: () => t('Revenir à l’accueil KaneMode'),
  osk: () => t('Ouvrir / fermer le clavier virtuel système'),
  screenshot: () => t('Prendre une capture d’écran (Game Bar)'),
  none: () => t('Désactivé'),
};

const actionText = code => (ACTION_LABELS[code] ? ACTION_LABELS[code]() : ACTION_LABELS.none());

/** Choisit l'onglet de manette par défaut selon le matériel et le réglage des symboles. */
export function defaultControllerTab(dev) {
  if (settings.padGlyphs === 'ps') return 'ps';
  if (dev && dev.handheld && /^rog-/.test(dev.handheld.id)) return 'ally';
  return 'xbox';
}

/** Construit les groupes de raccourcis adaptés à la manette `kind` et aux réglages actuels `cfg`. */
export function buildShortcutsFor(kind, cfg = settings) {
  const swap = !!cfg.padSwap;
  const comboOn = cfg.padComboShortcuts !== false;
  const guideOn = cfg.padGuideShortcuts !== false;

  const map = {
    ally: {
      note: t('Profil console ROG Ally / Ally X : inclut les boutons dédiés Command Center et Armoury Crate configurés dans Paramètres → Système.'),
      select: t('View (Select)'),
      start: t('Menu (Start)'),
      a: 'A', b: 'B', x: 'X', y: 'Y',
      lb: 'LB', rb: 'RB',
      system: [
        [[t('Bouton Command Center')], actionText(cfg.btnCC || 'taskview'), t('Bouton haut gauche · modifiable dans Paramètres → Système')],
        [[t('Bouton Armoury Crate')], actionText(cfg.btnAC || 'gamebar'), t('Bouton haut droit · appui court')],
        [[t('Armoury Crate'), t('maintenu 1 s')], actionText(cfg.btnACHold || 'home'), t('Appui long sur le bouton Armoury Crate')],
      ],
    },
    xbox: {
      note: t('Manettes Xbox Series, Xbox One, Elite et manettes PC compatibles XInput (filaire, dongle ou Bluetooth).'),
      select: t('View (Select)'),
      start: t('Menu (Start)'),
      a: 'A', b: 'B', x: 'X', y: 'Y',
      lb: 'LB', rb: 'RB',
      system: [
        [[t('Touche Xbox'), t('appui court')], t('Ouvrir / fermer la Game Bar'), t('Géré nativement par Windows')],
        [[t('Touche Xbox'), t('appui long')], t('Multitâche / Vue des tâches (mode Xbox)'), t('Ou extinction de la manette après 6 s')],
      ],
    },
    ps: {
      note: t('PlayStation DualSense (PS5), DualSense Edge et DualShock 4 (PS4) en USB ou Bluetooth · réglages dans Paramètres → Manette.'),
      select: 'Create / Share',
      start: 'Options',
      a: '✕', b: '○', x: '□', y: '△',
      lb: 'L1', rb: 'R1',
      system: [
        [[t('Bouton PS'), t('appui court')], guideOn ? actionText(cfg.padGuideShort || 'gamebar') : t('Désactivé'), guideOn ? t('Relâché avant 0,5 s') : t('Activez « Bouton PS / Home » dans Paramètres → Manette')],
        [[t('Bouton PS'), t('maintenu 0,5 s')], guideOn ? actionText(cfg.padGuideLong || 'taskview') : t('Désactivé'), t('Vibration courte à la détection')],
        [[t('Bouton Mute (DualSense)')], actionText(cfg.padExtraAction || 'taskview'), t('Un seul clic · jamais utilisé par les jeux PC')],
        ...(cfg.padTouchpadExtra ? [[[t('Clic pavé tactile')], actionText(cfg.padExtraAction || 'taskview'), t('Option activée dans Paramètres → Manette')]] : []),
      ],
    },
    nintendo: {
      note: t('Nintendo Switch Pro Controller et Joy-Con (gauche + droite) en USB ou Bluetooth · réglages dans Paramètres → Manette.'),
      select: '−',
      start: '+',
      a: 'A', b: 'B', x: 'X', y: 'Y',
      lb: 'L', rb: 'R',
      system: [
        [[t('Bouton Home'), t('appui court')], guideOn ? actionText(cfg.padGuideShort || 'gamebar') : t('Désactivé'), guideOn ? t('Relâché avant 0,5 s') : t('Activez « Bouton PS / Home » dans Paramètres → Manette')],
        [[t('Bouton Home'), t('maintenu 0,5 s')], guideOn ? actionText(cfg.padGuideLong || 'taskview') : t('Désactivé'), t('Vibration courte à la détection')],
        [[t('Bouton Capture')], actionText(cfg.padExtraAction || 'taskview'), t('Un seul clic · jamais utilisé par les jeux PC')],
      ],
    },
  };

  const c = map[kind] || map.xbox;
  const menuBtn = swap ? c.start : c.select;
  const qamBtn = swap ? c.select : c.start;

  const universal = comboOn ? [
    [[c.select, c.lb], t('Multitâche (Vue des tâches)'), t('Combinaison universelle · hors streaming KanePlay')],
    [[c.select, c.rb], t('Ouvrir / fermer la Game Bar'), t('Combinaison universelle · hors streaming KanePlay')],
    [[c.select, c.y], t('Ouvrir / fermer le clavier virtuel système'), t('Fonctionne au-dessus de n’importe quelle fenêtre ou jeu')],
  ] : [
    [[c.select, `${c.lb} / ${c.rb} / ${c.y}`], t('Combinaisons universelles désactivées'), t('Réactivables dans Paramètres → Manette')],
  ];

  return {
    note: c.note,
    groups: [
      {
        icon: 'i-gamepad',
        title: t('Navigation dans KaneMode'),
        rows: [
          [[c.a], t('Valider / Lancer / Ouvrir'), t('Bouton principal de confirmation')],
          [[c.b], t('Retour / Fermer le panneau'), t('Ferme aussi la Game Bar dans le widget KaneMode')],
          [[menuBtn], t('Menu principal KaneMode'), swap ? t('Inversé (Paramètres → Manette)') : t('Accès Accueil, Bibliothèque, Boutique, Paramètres…')],
          [[qamBtn], t('Accès rapide (performance, volume, 120 Hz…)'), t('LB / RB changent ensuite de section')],
          [[c.lb, c.rb], t('Changer d’onglet ou de catégorie'), t('Bibliothèque, Accès rapide, Widget Game Bar')],
          [[c.y], t('Recherche rapide / Favori'), t('Selon la page affichée')],
          [[c.x], t('Options supplémentaires / Filtres'), t('Fiche de jeu, Bibliothèque ou Boutique')],
        ],
      },
      {
        icon: 'i-view',
        title: t('Système, Game Bar & Multitâche'),
        rows: [...c.system, ...universal],
      },
      {
        icon: 'i-mouse',
        title: t('Mode souris (lanceurs, fenêtres et bureau)'),
        rows: [
          [[c.start, t('maintenu 1 s')], t('Activer / couper le mode souris'), t('Valable partout, même dans un jeu ou un lanceur')],
          [[t('Stick gauche / droit')], t('Déplacer le curseur'), t('Dans KaneMode : stick droit · ailleurs : stick gauche ou droit')],
          [[c.a], t('Clic gauche'), t('Hors de KaneMode')],
          [[c.y], t('Clic droit'), t('Menu contextuel Windows')],
          [[c.b], t('Page précédente / Retour'), t('Bouton retour souris')],
          [[c.lb], t('Clic du milieu'), t('Ouverture nouvel onglet')],
          [[c.rb], t('Page suivante'), t('Bouton avancer souris')],
          [[c.x, t('+ stick')], t('Défilement fluide (molette)'), t('Ou croix directionnelle par crans')],
        ],
      },
      {
        icon: 'i-bolt',
        title: t('En jeu : Émulation & Streaming KanePlay'),
        rows: [
          [[c.select, c.start, t('maintenu 5 s')], t('Quitter l’émulateur en gardant la partie'), t('Petite vibration à 5 s, puis relâchez')],
          [[c.select, c.start, t('maintenu 8 s')], t('Quitter l’émulateur et repartir du début'), t('Longue vibration à 8 s · oublie la reprise auto')],
          [[c.lb, c.rb, c.select, c.start], t('Menu KaneMode pendant le streaming KanePlay'), t('Accès rapide et réglages sans couper le flux')],
          [[c.lb, c.rb, c.select, c.y, t('maintenu 5 s')], t('Arrêter la session de streaming KanePlay'), t('Ferme proprement le flux et revient à KaneMode')],
        ],
      },
    ],
  };
}

let selectedTab = null;

/** Rend la vue complète des raccourcis par manette dans le conteneur `s`. */
export function renderShortcutsView(s, { h2, infoRow, device: dev }) {
  if (!selectedTab || !CONTROLLER_TABS.some(([id]) => id === selectedTab)) {
    selectedTab = defaultControllerTab(dev);
  }
  const head = el('div', 'set-row sc-picker');
  head.style.gridTemplateColumns = '1fr';
  head.append(el('div', 'txt', `<b>${esc(t('Choisir une manette'))}</b><small>${esc(t('Affiche les touches et raccourcis adaptés à votre manette et à vos réglages actuels'))}</small>`));
  const body = el('div', 'sc-groups');

  const draw = kind => {
    selectedTab = kind;
    const data = buildShortcutsFor(kind, settings);
    const nodes = [el('div', 'notice', esc(data.note))];
    for (const grp of data.groups) {
      const wrap = el('div', 'sc-group');
      wrap.append(el('h2', '', `${icon(grp.icon)}${esc(grp.title)}`));
      for (const [keys, title, desc] of grp.rows) {
        const pills = el('div', 'sc-keys', keys.map(k => `<kbd class="sc-key">${esc(k)}</kbd>`).join('<span class="sc-plus">+</span>'));
        const row = infoRow(wrap, esc(title), esc(desc), pills);
        row.classList.add('sc-row');
      }
      nodes.push(wrap);
    }
    body.replaceChildren(...nodes);
  };

  head.append(segmented(
    CONTROLLER_TABS.map(([value, label]) => ({ value, label })),
    selectedTab,
    v => draw(v),
    'sc-pad-type',
  ));
  s.append(head, body);
  draw(selectedTab);
}
