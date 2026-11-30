// Apply the FlyBot integration to an image's copy of the pinned Apache-2.0
// DS-Bot source. Keep the upstream tree and pin in Git independently verifiable.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sourceDir = fileURLToPath(new URL('../ds-bot-upstream/ds-bot/', import.meta.url))
const patch = fileURLToPath(new URL('./native-ds-bot.patch', import.meta.url))
const files = {
  'client.js': [
    '68f921462e83b86cba63d5fa3b8a762f576a089776991ce08ad7a1f808f31c8e',
    '6049d5c62477163b50c5c64620080091768d4c1ddac745082fa82cfa62fbfa50',
  ],
  'src/client/at-menu.js': [
    'a0feee8fdb684324e7160f422c7930ec4ae032ef214d5d4651a7f6ede3c82124',
    'c140f61764159ffc74cd7a17f613b390411342d6cbd1f7cb692bf597f335ebe1',
  ],
  'src/client/group-settings.js': [
    'a1232c5dbf1a55e8cecc6cff69030ece57723b9c68fa3be5bf74eefa5e7e4bf6',
    '1101751ceab354570805868838634283fa02af5e36fcc78510586f4288d99058',
  ],
  'src/client/locales/zh.js': [
    'af579a0a98def9607e351cd192697d0aa107310bc57372b59b7c273bb5f1aa29',
    '21fb15494050d16015574e0865a9a36225ff3ab67a728bfbba92d4889cbc59f3',
  ],
  'src/client/new-chat.js': [
    '41079183e634a9577994f6224ebbecfb51260b0563da4a225128f353e5ddbee6',
    '5044a4961f16d7f1cc6143b9e41ed29b182038187718f9b762d14be279dfc20f',
  ],
  'src/client/team-core/actions.js': [
    'b43c21963f071578e0ece00ae1550d70b040132551109d9eb414dfa9d36e1ec7',
    'bea7fb0ee48e2596a253f8981f754e210f4d2e1a5176e7403c4982eaa3e99de4',
  ],
  'src/host/bot-tasks.js': [
    'e33e1cbde1523590c119624358f6912f3ea5e9b24bb26c2454e88dbae3b2b407',
    'c88fcf3e869007e5feafaeedd40daa0bad64d653d1a6419e1648b6fd40fcb106',
  ],
  'src/host/capabilities.js': [
    '059b665e25ee19f2ff48bc7d073376a72172a9d639846760b9406311db1fb480',
    '6b13e4e6523284f68243fab4816f168adb198a2007661ea89517a859bf8d6da4',
  ],
  'src/host/channel.js': [
    '0c06ce9c49e4c7816a7cea8f68385baeb90d74c5e9d9c776b596769efa60a680',
    '379d9f809d550d64b2aa9fe8c3a7eb851c77002859de706f8ce5cb65b31057bd',
  ],
  'src/host/parts.js': [
    '1dce61688ae66ab495be277d235510ad0fc543993e97f964a76e877c2580d78c',
    '95d9da416b79ddf5f0c01ecd45edeabf250d4ea3698a1555114b66fe0b8968bc',
  ],
  'src/host/store.js': [
    'c06fa5dbbd0da64ddae7b5cf26b028f6fa442ffb7829ead941671041721edbcf',
    'ae4d75634fe96472ae111903b438cac7dca3c2ea67a2356bdd6f4b66a8ce1086',
  ],
  'src/host/threads.js': [
    'eed00a8b47a9d6a44a57354b4710b0a6621bc9088a379edc8e77859575c4c741',
    '104b9bf970d16467fecbb4f3c25d0c2f4e4bc6208cb20439697c24522a4ba697',
  ],
  'src/host/groups.js': [
    '87699fb2b4f21f6bcca7ccd10ffaea7f6f672236034dfbc4d294b36e9f982d96',
    '38f6e5905f5a45905f83f9e4f21984ae9b2dab87d831ab157fa820ddab8c9998',
  ],
  'src/host/tools.js': [
    'f49dfec1bf2bbd563222b323ac8fc6a939fd169073df3bbbbe9a4fd9cc5736f3',
    '37e847d3ca019d3e7c8190985664392b67410fb9646cc4d5903ad3c1388faf2d',
  ],
  'src/host/roster.js': [
    '4fa6481af0c5c93587e7f6f837679c427afa560d6a8bffa06eb5b13bb72255ab',
    '3f41c582b540917018e6df7a4d69bf80ee697fe9fd6ac25eaad1b5a25cc5e548',
  ],
  'src/host/prompt.js': [
    'e5337052b15925d90ca031ad823d0bd296bd30a4e6915c98a285a1bb589e1a39',
    '4243cd66d747d5288c5dbb2246a11f3137a90e18aa14d6301547f79e9d265051',
  ],
  'src/host/connectors/index.js': [
    'add92ec0145f91e594e927771ef6870da31509a778e01837b61b5a6d38205eea',
    'b80395d2b8b17416efe269e9927b4e8631523e1e3de6e7e970deb4398cface11',
  ],
}

const digest = (root, path) => createHash('sha256').update(readFileSync(join(root, path))).digest('hex')

export function applyNativeOverlay(root) {
  const observed = Object.entries(files).map(([path, [upstream, deployed]]) => ({
    path, upstream, deployed, bytes: digest(root, path),
  }))
  if (observed.every(file => file.bytes === file.deployed)) return
  const invalid = observed.find(file => file.bytes !== file.upstream)
  if (invalid) throw new Error(`Unexpected pinned DS-Bot source: ${invalid.path}`)
  execFileSync('git', ['apply', '--check', patch], { cwd: root, stdio: 'inherit' })
  execFileSync('git', ['apply', patch], { cwd: root, stdio: 'inherit' })
  for (const { path, deployed } of observed) {
    if (digest(root, path) !== deployed) throw new Error(`Unexpected DS-Bot overlay result: ${path}`)
  }
}

export function assertNativeConsentOverlay(root = sourceDir) {
  const path = 'src/host/capabilities.js'
  if (digest(root, path) !== files[path][1]) {
    throw new Error('Build the FlyBot image to load the FlyBot native skill consent integration')
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Pass the image build copy of the DS-Bot source directory')
  applyNativeOverlay(resolve(process.argv[2]))
}
