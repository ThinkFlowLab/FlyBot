// IM: talk to Bots from chat apps. A connection is one IM bot account bound to a Bot;
// direct chats reach that Bot, platform group chats can be bound to a DS Bot group.
// The platform adapters (im/platforms/) own the wire; this module owns pairing,
// routing, cards and the send queues. Only the dsh holding the team lock connects.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { replaceFile, syncDirRequired } from '../files.js'
import { viewCardImText } from '../parts.js'
import { imPlatform, IM_PLATFORMS } from '../../shared/im-platforms.js'
import { inlineUntrusted } from '../../shared/quoted-text-fence.js'
import { REPLY_KIND, shouldHideSilentText, SOURCE_KIND } from '../constants.js'
import { IM_CHANNEL_SOURCE_KIND, isContextOnlySource } from '../context-messages.js'
import { normalizeImOrigin, sameImChat, sameImOrigin } from './origin.js'
import { extractLocalMarkdownFiles, extractLocalMarkdownImages, prepareOutboundReply } from './outbound-images.js'
import { resolveOutboundFile } from './outbound-files.js'
import { adapters } from './platforms/index.js'
import { boundedFetch } from './platforms/media.js'
import { imViewChoices } from './view-choices.js'
import { imViewFormText, isLegacyImViewFormAnswer, parseImViewForm } from './view-form.js'

const RECONCILE_MS = 15_000
const RUNTIME_SAVE_MS = 400
const RECENT_VIEW_CODES_KEEP = 100
const VIEW_REPLY_VERSION = 2
const RETRY_MS = 5_000
// A send that keeps failing is given up on, with a bounded backoff, so one broken
// message cannot hold every later message in the same chat forever (#1417).
const RETRY_MAX_MS = 30_000
const SEND_ATTEMPTS = 4
const TYPING_MS = 4_000
const CONSUMED_REQUESTS_KEEP = 200
const WEIXIN_REQUESTS_KEEP = 200
const FAILED_SENDS_MAX_PER_CHAT = 10
const FAILED_IMAGE_BYTES_MAX = 20 * 1024 * 1024
const REQUESTS_MAX = 1_000
const RESUMED_ORIGINS_MAX = 200
const WITHHELD_ORIGINS_MAX = 500
// Live background jobs and subagents whose launch turn carried an IM chat (#2033).
// One settlement can arrive after that turn ended; the record is one-shot, so dead
// entries are only ever lost memory — keep the store small.
const LAUNCH_ORIGINS_MAX = 200
const TAINTED_COORD_WORKS_MAX = 500
const IM_VIA_SEQS_MAX = 500
const NUMBERS = /^\s*\d+(\s+\d+)*\s*$/
// A quoted reply is answered with the message it quotes: the last messages sent
// to a chat are kept by the ids the platform named them, and only their start.
const SENT_KEEP = 20
const SENT_TEXT_LIMIT = 1_000
const QUOTE_LIMIT = 500
// A platform may report several id aliases and a long text. Bound each entry
// too, so no single message can by itself fill the whole store.
const SENT_ID_LIMIT = 16
const SENT_ID_LEN = 100
// The runtime file is written as one blob. Keep the whole sent-message store
// bounded even with many chats, so a connection with lots of chats cannot grow
// it without limit (#1306 review).
const SENT_STORE_LIMIT = 200_000

// Keep the global cap as well as each chat's cap, evicting the oldest entries
// first. Empty lists still count toward the limit until eviction is done.
export function capSentStore(sent) {
  let size = JSON.stringify(sent).length
  if (size <= SENT_STORE_LIMIT) return
  const byAge = []
  for (const [chatKey, list] of Object.entries(sent)) {
    if (!Array.isArray(list)) continue
    for (const entry of list) byAge.push({ chatKey, entry, age: Number(entry?.at) || 0 })
  }
  byAge.sort((a, b) => a.age - b.age)
  for (const { chatKey, entry } of byAge) {
    if (size <= SENT_STORE_LIMIT) break
    const list = sent[chatKey]
    const at = list.indexOf(entry)
    if (at === -1) continue
    list.splice(at, 1)
    size -= JSON.stringify(entry).length + (list.length > 0 ? 1 : 0)
  }
  for (const [chatKey, list] of Object.entries(sent)) {
    if (Array.isArray(list) && list.length === 0) delete sent[chatKey]
  }
}

const secretField = key => key.replace(/[A-Z]/g, char => `_${char}`).toUpperCase()

export function install(rt) {
  const { ctx, state } = rt
  const imDir = join(rt.home, 'im')
  const langKey = () => {
    const label = String(rt.uiLanguage?.() ?? '')
    if (label.startsWith('Traditional Chinese')) return 'zh-TW'
    if (label.startsWith('Chinese')) return 'zh'
    if (label.startsWith('Japanese')) return 'ja'
    if (label.startsWith('Korean')) return 'ko'
    if (label.startsWith('Spanish')) return 'es'
    if (label.startsWith('French')) return 'fr'
    if (label.startsWith('German')) return 'de'
    return 'en'
  }
  const text = (key, values = {}) => {
    const lang = langKey()
    const table = {
      en: {
        requested: 'A connection request was sent to DS Bot; allow it in Settings → IM on the computer.',
        unbound: 'This IM bot is not bound to a Bot yet; pick one in DS Bot Settings → IM.',
        unboundGroup: 'This group is not bound yet; pick a group or a Bot for it in DS Bot Settings → IM.',
        connected: `Connected — you can talk to ${values.target} now.`,
        stopped: 'Stopped.',
        idle: 'Nothing is running.',
        backgroundRetired: '/background is retired. Send a message directly to queue it, or use /steer <message>.',
        steerUsage: 'Write a message after /steer.',
        stale: 'This card was already answered.',
        noFile: 'This file cannot be sent here; send it on the computer.',
        greeting: `Hello, I am ${values.name}.`,
        question: `${values.bot} asks: `,
        approval: `${values.bot} asks for approval: `,
        privacyApproval: `${values.bot} needs your approval — please review it on your computer or phone.`,
        privacyApprovalRefused: 'Privacy approvals must be completed on your computer or phone.',
        localApprovalRefused: 'This approval must be completed on your computer or phone.',
        secretAsk: `${values.bot} needs the key ${values.name} — fill it on the computer or the phone app.`,
        viewShow: `${values.bot} shared a card — answer it on the computer or the phone app.`,
        answered: 'answered',
        numbers: 'reply with the number',
        numbersMulti: 'reply with the numbers, separated by spaces',
        quoteEarlier: 'Replying to an earlier message:',
        quoteMissing: 'Replying to an earlier message (its text is not available).',
        allow: 'Allow once',
        reject: 'Reject',
      },
      zh: {
        requested: '已向 DS Bot 发出连接请求，请在电脑上的 DS Bot 设置 → IM 里允许。',
        unbound: '这个 IM 机器人还没绑定 Bot，请在 DS Bot 设置 → IM 里选一个。',
        unboundGroup: '这个群还没绑定，请在 DS Bot 设置 → IM 里给它选一个群或 Bot。',
        connected: `已连接，现在可以和 ${values.target} 说话了。`,
        stopped: '已停下。',
        idle: '现在没有在做的活。',
        backgroundRetired: '/background 已下线。直接发消息会排队处理，或用 /steer <内容> 插话。',
        steerUsage: '请在 /steer 后写要插话的内容。',
        stale: '这张卡已经答过了。',
        noFile: '这个文件发不过去，请在电脑上发。',
        greeting: `你好，我是 ${values.name}。`,
        question: `${values.bot} 问你：`,
        approval: `${values.bot} 请你审批：`,
        privacyApproval: `${values.bot} 需要你审批，请在电脑或手机 App 上查看。`,
        privacyApprovalRefused: '隐私审批必须在电脑或手机 App 上完成。',
        localApprovalRefused: '此审批必须在电脑或手机 App 上完成。',
        secretAsk: `${values.bot} 要密钥 ${values.name}，请在电脑或手机 App 上填。`,
        viewShow: `${values.bot} 发了一个卡片，请在电脑或手机 App 上回复。`,
        answered: '已答',
        numbers: '回复编号',
        numbersMulti: '回复编号，多选用空格隔开',
        quoteEarlier: '引用了一条更早的消息：',
        quoteMissing: '引用了一条更早的消息（内容不可见）。',
        allow: '允许一次',
        reject: '拒绝',
      },
      'zh-TW': {
        requested: '已向 DS Bot 發出連線請求，請在電腦上的 DS Bot 設定 → IM 裡允許。',
        unbound: '這個 IM 機器人還沒綁定 Bot，請在 DS Bot 設定 → IM 裡選一個。',
        unboundGroup: '這個群還沒綁定，請在 DS Bot 設定 → IM 裡給它選一個群或 Bot。',
        connected: `已連線，現在可以和 ${values.target} 說話了。`,
        stopped: '已停下。',
        idle: '現在沒有在做的活。',
        backgroundRetired: '/background 已下線。直接發訊息會排隊處理，或用 /steer <內容> 插話。',
        steerUsage: '請在 /steer 後寫要插話的內容。',
        stale: '這張卡已經答過了。',
        noFile: '這個檔案傳不過去，請在電腦上傳。',
        greeting: `你好，我是 ${values.name}。`,
        question: `${values.bot} 問你：`,
        approval: `${values.bot} 請你審批：`,
        privacyApproval: `${values.bot} 需要你審批，請在電腦或手機 App 上查看。`,
        privacyApprovalRefused: '隱私審批必須在電腦或手機 App 上完成。',
        localApprovalRefused: '此審批必須在電腦或手機 App 上完成。',
        secretAsk: `${values.bot} 要金鑰 ${values.name}，請在電腦或手機 App 上填。`,
        viewShow: `${values.bot} 發了一個卡片，請在電腦或手機 App 上回覆。`,
        answered: '已答',
        numbers: '回覆編號',
        numbersMulti: '回覆編號，多選用空格隔開',
        quoteEarlier: '引用了更早的一則訊息：',
        quoteMissing: '引用了更早的一則訊息（內容不可見）。',
        allow: '允許一次',
        reject: '拒絕',
      },
      ja: {
        requested: 'DS Bot に接続リクエストを送信しました。PC の DS Bot 設定 → IM で許可してください。',
        unbound: 'この IM ボットはまだ Bot に紐付けられていません。DS Bot 設定 → IM で選択してください。',
        unboundGroup: 'このグループはまだ紐付けられていません。DS Bot 設定 → IM でグループまたは Bot を選択してください。',
        connected: `接続しました。${values.target} と話せます。`,
        stopped: '停止しました。',
        idle: '実行中のタスクはありません。',
        backgroundRetired: '/background は廃止されました。そのままメッセージを送ると順番に処理されます。割り込む場合は /steer <メッセージ> を使ってください。',
        steerUsage: '/steer の後にメッセージを入力してください。',
        stale: 'このカードは回答済みです。',
        noFile: 'このファイルはここでは送信できません。PC から送信してください。',
        greeting: `こんにちは、${values.name} です。`,
        question: `${values.bot} からの質問：`,
        approval: `${values.bot} からの承認リクエスト：`,
        privacyApproval: `${values.bot} の承認が必要です。PC またはスマホアプリで確認してください。`,
        privacyApprovalRefused: 'プライバシー承認は PC またはスマホアプリで完了してください。',
        localApprovalRefused: 'この承認は PC またはスマホアプリで完了してください。',
        secretAsk: `${values.bot} がシークレット ${values.name} を必要としています。PC またはスマホアプリで入力してください。`,
        viewShow: `${values.bot} がカードを共有しました。PC またはスマホアプリで回答してください。`,
        answered: '回答済み',
        numbers: '番号を返信',
        numbersMulti: '番号をスペース区切りで返信',
        quoteEarlier: '以前のメッセージへの返信です：',
        quoteMissing: '以前のメッセージへの返信です（本文は取得できませんでした）。',
        allow: '1回許可',
        reject: '拒否',
      },
      ko: {
        requested: 'DS Bot에 연결 요청을 보냈습니다. 컴퓨터의 DS Bot 설정 → IM에서 허용해 주세요.',
        unbound: '이 IM 봇은 아직 Bot에 연결되지 않았습니다. DS Bot 설정 → IM에서 선택해 주세요.',
        unboundGroup: '이 그룹은 아직 연결되지 않았습니다. DS Bot 설정 → IM에서 그룹이나 Bot을 선택해 주세요.',
        connected: `연결되었습니다. 이제 ${values.target}와(과) 대화할 수 있습니다.`,
        stopped: '중지되었습니다.',
        idle: '진행 중인 작업이 없습니다.',
        backgroundRetired: '/background 명령은 종료되었습니다. 메시지를 그대로 보내면 대기열에 추가되며, 끼어들려면 /steer <메시지>를 사용하세요.',
        steerUsage: '/steer 뒤에 보낼 메시지를 입력해 주세요.',
        stale: '이미 응답한 카드입니다.',
        noFile: '이 파일은 여기서 보낼 수 없습니다. 컴퓨터에서 보내 주세요.',
        greeting: `안녕하세요, ${values.name}입니다.`,
        question: `${values.bot}의 질문: `,
        approval: `${values.bot}의 승인 요청: `,
        privacyApproval: `${values.bot}의 승인이 필요합니다. 컴퓨터나 휴대폰 앱에서 확인해 주세요.`,
        privacyApprovalRefused: '프라이버시 승인은 컴퓨터나 휴대폰 앱에서 완료해야 합니다.',
        localApprovalRefused: '이 승인은 컴퓨터나 휴대폰 앱에서 완료해야 합니다.',
        secretAsk: `${values.bot}에서 시크릿 ${values.name}이(가) 필요합니다. 컴퓨터나 휴대폰 앱에서 입력해 주세요.`,
        viewShow: `${values.bot}에서 카드를 보냈습니다. 컴퓨터나 휴대폰 앱에서 응답해 주세요.`,
        answered: '응답함',
        numbers: '번호로 답장',
        numbersMulti: '공백으로 구분하여 번호로 답장',
        quoteEarlier: '이전 메시지에 대한 답장입니다: ',
        quoteMissing: '이전 메시지에 대한 답장입니다(본문을 가져올 수 없습니다).',
        allow: '한 번 허용',
        reject: '거부',
      },
      es: {
        requested: 'Se envió una solicitud de conexión a DS Bot; permítela en Ajustes → IM en el ordenador.',
        unbound: 'Este bot de IM aún no está vinculado a un Bot; elige uno en Ajustes de DS Bot → IM.',
        unboundGroup: 'Este grupo aún no está vinculado; elige un grupo o un Bot en Ajustes de DS Bot → IM.',
        connected: `Conectado — ya puedes hablar con ${values.target}.`,
        stopped: 'Detenido.',
        idle: 'No hay nada en curso.',
        backgroundRetired: '/background se ha retirado. Envía un mensaje directamente para ponerlo en cola, o usa /steer <mensaje>.',
        steerUsage: 'Escribe un mensaje después de /steer.',
        stale: 'Esta tarjeta ya fue respondida.',
        noFile: 'Este archivo no se puede enviar por aquí; envíalo desde el ordenador.',
        greeting: `Hola, soy ${values.name}.`,
        question: `${values.bot} pregunta: `,
        approval: `${values.bot} pide aprobación: `,
        privacyApproval: `${values.bot} necesita tu aprobación — revísala en tu ordenador o teléfono.`,
        privacyApprovalRefused: 'Las aprobaciones de privacidad deben completarse en tu ordenador o teléfono.',
        localApprovalRefused: 'Esta aprobación debe completarse en tu ordenador o teléfono.',
        secretAsk: `${values.bot} necesita la clave ${values.name} — rellénala en el ordenador o en la app móvil.`,
        viewShow: `${values.bot} compartió una tarjeta — respóndela en el ordenador o en la app móvil.`,
        answered: 'respondido',
        numbers: 'responde con el número',
        numbersMulti: 'responde con los números separados por espacios',
        quoteEarlier: 'Respondiendo a un mensaje anterior: ',
        quoteMissing: 'Respondiendo a un mensaje anterior (su texto no está disponible).',
        allow: 'Permitir una vez',
        reject: 'Rechazar',
      },
      fr: {
        requested: 'Une demande de connexion a été envoyée à DS Bot ; autorisez-la dans Paramètres → IM sur l’ordinateur.',
        unbound: 'Ce bot IM n’est pas encore lié à un Bot ; choisissez-en un dans Paramètres DS Bot → IM.',
        unboundGroup: 'Ce groupe n’est pas encore lié ; choisissez un groupe ou un Bot dans Paramètres DS Bot → IM.',
        connected: `Connecté — vous pouvez maintenant parler à ${values.target}.`,
        stopped: 'Arrêté.',
        idle: 'Rien n’est en cours.',
        backgroundRetired: '/background a été retiré. Envoyez un message directement pour le mettre en file d’attente, ou utilisez /steer <message>.',
        steerUsage: 'Écrivez un message après /steer.',
        stale: 'Cette carte a déjà reçu une réponse.',
        noFile: 'Ce fichier ne peut pas être envoyé ici ; envoyez-le depuis l’ordinateur.',
        greeting: `Bonjour, je suis ${values.name}.`,
        question: `${values.bot} demande : `,
        approval: `${values.bot} demande une approbation : `,
        privacyApproval: `${values.bot} a besoin de votre approbation — veuillez la consulter sur votre ordinateur ou votre téléphone.`,
        privacyApprovalRefused: 'Les approbations de confidentialité doivent être effectuées sur votre ordinateur ou votre téléphone.',
        localApprovalRefused: 'Cette approbation doit être effectuée sur votre ordinateur ou votre téléphone.',
        secretAsk: `${values.bot} a besoin de la clé ${values.name} — renseignez-la sur l’ordinateur ou l’application mobile.`,
        viewShow: `${values.bot} a partagé une carte — répondez-y sur l’ordinateur ou l’application mobile.`,
        answered: 'répondu',
        numbers: 'répondez avec le numéro',
        numbersMulti: 'répondez avec les numéros séparés par des espaces',
        quoteEarlier: 'Réponse à un message précédent : ',
        quoteMissing: 'Réponse à un message précédent (son texte n’est pas disponible).',
        allow: 'Autoriser une fois',
        reject: 'Refuser',
      },
      de: {
        requested: 'Eine Verbindungsanfrage wurde an DS Bot gesendet; erlaube sie am Computer unter Einstellungen → IM.',
        unbound: 'Dieser IM-Bot ist noch keinem Bot zugewiesen; wähle einen in den DS Bot-Einstellungen → IM.',
        unboundGroup: 'Diese Gruppe ist noch nicht zugewiesen; wähle eine Gruppe oder einen Bot in den DS Bot-Einstellungen → IM.',
        connected: `Verbunden — du kannst jetzt mit ${values.target} sprechen.`,
        stopped: 'Gestoppt.',
        idle: 'Aktuell läuft nichts.',
        backgroundRetired: '/background wurde eingestellt. Sende eine Nachricht direkt für die Warteschlange oder nutze /steer <Nachricht>.',
        steerUsage: 'Schreibe eine Nachricht nach /steer.',
        stale: 'Diese Karte wurde bereits beantwortet.',
        noFile: 'Diese Datei kann hier nicht gesendet werden; sende sie am Computer.',
        greeting: `Hallo, ich bin ${values.name}.`,
        question: `${values.bot} fragt: `,
        approval: `${values.bot} bittet um Freigabe: `,
        privacyApproval: `${values.bot} benötigt deine Freigabe — bitte prüfe sie am Computer oder auf dem Smartphone.`,
        privacyApprovalRefused: 'Datenschutz-Freigaben müssen am Computer oder auf dem Smartphone abgeschlossen werden.',
        localApprovalRefused: 'Diese Freigabe muss am Computer oder auf dem Smartphone abgeschlossen werden.',
        secretAsk: `${values.bot} benötigt den Schlüssel ${values.name} — gib ihn am Computer oder in der Smartphone-App ein.`,
        viewShow: `${values.bot} hat eine Karte geteilt — beantworte sie am Computer oder in der Smartphone-App.`,
        answered: 'beantwortet',
        numbers: 'mit der Nummer antworten',
        numbersMulti: 'mit durch Leerzeichen getrennten Nummern antworten',
        quoteEarlier: 'Antwort auf eine frühere Nachricht: ',
        quoteMissing: 'Antwort auf eine frühere Nachricht (ihr Text ist nicht verfügbar).',
        allow: 'Einmal erlauben',
        reject: 'Ablehnen',
      },
    }
    return (table[lang] ?? table.en)[key] ?? key
  }

  // ---------------------------------------------------------------- runtime file
  const runtimes = new Map() // id → { data: {runtime, cards, sent}, timer }
  const resendCards = new WeakSet()
  const inFlightCards = new Set()
  const inFlightCardKey = (connId, cardKey, chatKey) => `${connId}\0${cardKey}\0${chatKey}`
  const MAX_SEEN_INBOUND_IDS = 1000
  const seenInboundIds = new Set()
  const markInboundSeen = (key) => {
    if (seenInboundIds.has(key)) return false
    seenInboundIds.add(key)
    while (seenInboundIds.size > MAX_SEEN_INBOUND_IDS) {
      seenInboundIds.delete(seenInboundIds.values().next().value)
    }
    return true
  }
  const isLegacyPrivacyCard = cardKey => cardKey.startsWith('a:') && rt.isPrivacyApproval?.(cardKey.slice(2)) === true
  // One load per connection at a time: without it, `start()` and a concurrent
  // card dispatch each read the file and build their own held object, and the
  // loser's writes (offset, cursor, context tokens) never reach disk again.
  const runtimeLoads = new Map() // id → Promise<held>
  const runtimeOf = (id) => {
    const held = runtimes.get(id)
    if (held !== undefined) return Promise.resolve(held)
    const loading = runtimeLoads.get(id)
    if (loading !== undefined) return loading
    const load = loadRuntime(id)
    runtimeLoads.set(id, load)
    const cleanup = () => { if (runtimeLoads.get(id) === load) runtimeLoads.delete(id) }
    load.then(cleanup, cleanup)
    return load
  }
  const loadRuntime = async (id) => {
    let held = runtimes.get(id)
    if (held !== undefined) return held
    let data
    try {
      data = JSON.parse(await readFile(join(imDir, `${id}.json`), 'utf8'))
    } catch (error) {
      // Only a genuinely missing file starts an empty runtime. A read error,
      // a permission problem or corrupt JSON must surface instead of being
      // overwritten with empty state — that would silently drop the adapter's
      // cursor and every card record the connection had.
      if (error?.code !== 'ENOENT') {
        rt.warn('ds-bot: im runtime %s could not be read (%s); leaving the file untouched', id, error?.message ?? error)
        throw error
      }
      data = undefined
    }
    const cards = data?.cards !== null && typeof data?.cards === 'object' ? data.cards : {}
    let viewCodeSeq = Number.isSafeInteger(data?.viewCodeSeq) && data.viewCodeSeq > 0 ? data.viewCodeSeq : 0
    const previousCodes = Object.values(data?.viewCodes ?? {}).flat().concat(Object.values(data?.viewCodeHighWater ?? {}))
    for (const number of previousCodes) {
      if (!Number.isSafeInteger(number) || number < 1) continue
      viewCodeSeq = Math.max(viewCodeSeq, number)
    }
    const hasPrivacyScrub = data?.privacyCardsScrubbed === true
    let scrubbedLegacyPrivacy = false
    for (const [cardKey, entries] of Object.entries(cards)) {
      for (const entry of entries) {
        // One-time migration on upgrade: scrub `entry.text` from ALL pre-existing `a:` cards
        // (including v0.4.2 SQLite-less cards where the Bot may later have disabled private mode)
        // so legacy private approval text can never be re-transmitted on settle/edit.
        // Post-upgrade normal approvals on Private Bots stay intact; only verified privacy
        // approval IDs under legacy `a:` keys are scrubbed after migration completes.
        const shouldScrub = (!hasPrivacyScrub && cardKey.startsWith('a:')) || isLegacyPrivacyCard(cardKey)
        if (shouldScrub && entry.text !== undefined) {
          entry.text = undefined
          scrubbedLegacyPrivacy = true
        }
        const code = /^V([1-9]\d*)$/.exec(entry.code ?? '')
        const number = code === null ? 0 : Number(code[1])
        if (code !== null && Number.isSafeInteger(number)) {
          viewCodeSeq = Math.max(viewCodeSeq, number)
        }
        const incomplete = entry.delivered === false || entry.delivered !== true && entry.messageId === undefined
        if (code !== null && entry.answer === undefined && (entry.replyVersion !== VIEW_REPLY_VERSION || incomplete)) resendCards.add(entry)
      }
    }
    const hasLegacyCutoff = Number.isSafeInteger(data?.legacyViewCodeCutoff) && data.legacyViewCodeCutoff >= 0
    held = {
      data: {
        runtime: data?.runtime !== null && typeof data?.runtime === 'object' ? data.runtime : {},
        cards,
        sent: data?.sent !== null && typeof data?.sent === 'object' ? data.sent : {},
        viewCodeSeq,
        legacyViewCodeCutoff: hasLegacyCutoff ? data.legacyViewCodeCutoff : viewCodeSeq,
        privacyCardsScrubbed: true,
      },
      timer: undefined,
    }
    if (!hasLegacyCutoff || !hasPrivacyScrub || scrubbedLegacyPrivacy) {
      // The migration write must land BEFORE the held entry is published:
      // publishing it first would let every later call treat the in-memory
      // object as durably backed even when the write failed, and the migration
      // loss would never surface again. A failure here rejects the load, so
      // `runtimeLoads` stays clean and the next access retries the whole load.
      if (runtimeWritesClosed || rt.readOnly() !== undefined) {
        // read-only or shutting down: nothing is ever written, publish as-is.
      } else {
        await queueRuntimeWrite(id, held)
      }
    }
    runtimes.set(id, held)
    return held
  }
  // A connection deleted from state no longer owns a runtime file: nothing a
  // queued write still carries may resurrect it after `im-remove`.
  const runtimeOwnsFile = id => connections()[id] !== undefined
  const DISPOSE_DRAIN_MS = 2_000
  let runtimeWritesClosed = false
  const scheduleWrite = (id) => {
    if (stopped || runtimeWritesClosed) return
    const held = runtimes.get(id)
    if (held === undefined || held.timer !== undefined) return
    held.timer = setTimeout(() => {
      held.timer = undefined
      if (runtimeWritesClosed) return
      void writeRuntime(id).catch(error => rt.warn('ds-bot: im runtime %s not saved: %s', id, error))
    }, RUNTIME_SAVE_MS)
    held.timer.unref?.()
  }
  const queueRuntimeWrite = (id, held, { force = false, clearRuntimeKeys = false, durable = false } = {}) => {
    held.write = (held.write ?? Promise.resolve()).catch(() => {}).then(() => persistRuntime(id, held, { force, clearRuntimeKeys, durable }))
    return held.write
  }
  const writeRuntime = (id) => {
    const held = runtimes.get(id)
    if (held === undefined || runtimeWritesClosed || rt.readOnly() !== undefined) return Promise.resolve()
    return queueRuntimeWrite(id, held)
  }
  const persistRuntime = async (id, held, { force = false, clearRuntimeKeys = false, durable = false } = {}) => {
    if (!force && runtimeWritesClosed) return
    if (!runtimeOwnsFile(id)) return
    await mkdir(imDir, { recursive: true })
    const temp = join(imDir, `${id}.${process.pid}.tmp`)
    // `sent` only exists for platforms that can quote (weixin): a runtime file
    // with no recorded messages is written exactly like an older one, without
    // the empty object. Reading still defaults a missing `sent` to {}.
    const { cards, sent } = held.data
    // `clearRuntimeKeys` writes the adapter-state object minus its cursor keys
    // WITHOUT mutating the in-memory copy: the account swap's cursor reset is
    // atomic exactly because no write that executes before it can ever see —
    // and persist — the cleared state, so a failed reset leaves the disk
    // carrying the old account's cursor exactly as it was.
    const runtime = clearRuntimeKeys === true
      ? Object.fromEntries(Object.entries(held.data.runtime).filter(([key]) => key !== 'offset' && key !== 'cursor'))
      : held.data.runtime
    const data = Object.keys(sent).length > 0 ? { runtime, cards, sent } : { runtime, cards }
    if (held.data.viewCodeSeq > 0) data.viewCodeSeq = held.data.viewCodeSeq
    data.legacyViewCodeCutoff = held.data.legacyViewCodeCutoff
    if (held.data.privacyCardsScrubbed === true) data.privacyCardsScrubbed = true
    try {
      // A durable write (the account swap's cursor reset) flushes its bytes
      // BEFORE the rename publishes them: an unflushed rename that survives
      // the crash could come back empty or partial, and the reset would look
      // done on disk without ever having been written (#2238). Ordinary cursor
      // writes stay unflushed on purpose — losing one just redelivers updates
      // the dedupe evidence drops — so the per-batch fsync cost is paid only
      // at the one barrier that needs it.
      await writeFile(temp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600, flush: durable })
      await chmod(temp, 0o600)
      // Test-only hook: the durability tests park the write right here —
      // temp file written, rename not done — to deterministically overlap
      // im-remove/im-update with an in-flight write instead of racing a
      // filesystem poll. Production never sets it.
      if (typeof rt.imRuntimeWriteBarrier === 'function') await rt.imRuntimeWriteBarrier(id, temp)
      await replaceFile(temp, join(imDir, `${id}.json`))
      // The durable barrier's ordering guarantee: the rename's directory entry
      // must be proven flushed before the caller may treat the reset as done
      // and clear the swap markers in state.json. A real fsync failure — and on
      // POSIX also a directory fsync that cannot even be attempted
      // (`syncDirRequired` rejects both with EDURABILITY) — throws past the
      // publish: the file IS renamed on disk, but only the reset retry may
      // treat it as unfinished; the parked runner and the markers keep every
      // polling path closed. A platform that cannot fsync directories at all
      // (Windows) degrades to the flushed-bytes write, the strongest ordering
      // that platform offers.
      if (durable) await syncDirRequired(imDir)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }
  const runtimeEnv = async (id) => {
    const held = await runtimeOf(id)
    return {
      get: () => held.data.runtime,
      set: (patch) => {
        Object.assign(held.data.runtime, patch)
        scheduleWrite(id)
      },
    }
  }
  // The connection runtime file: adapter state, the sent cards and, on platforms
  // that quote, the messages last sent to each chat. Written as one file, so it
  // all has to stay small.
  const dataOf = async (id) => (await runtimeOf(id)).data
  // Sent cards: cardKey → [{ chatKey, messageId, answer? }]. Persisted so a restart
  // does not send a card twice; an `answer` marks it settled from this side.
  const markCard = async (id, cardKey, chatKey, messageId, body) => {
    const flightKey = inFlightCardKey(id, cardKey, chatKey)
    try {
      const data = await dataOf(id)
      const entries = data.cards[cardKey] ?? []
      const held = entries.find(entry => entry.chatKey === chatKey)
      const legacyPrivacy = cardKey.startsWith('a:') && isPrivacyApprovalId(cardKey.slice(2))
      const safeBody = legacyPrivacy ? undefined : body
      if (held !== undefined) {
        held.messageId = messageId ?? held.messageId
        held.text = legacyPrivacy ? undefined : (safeBody ?? held.text)
        held.delivered = true
      } else {
        entries.push({ chatKey, messageId, text: safeBody, delivered: true })
      }
      data.cards[cardKey] = entries
      scheduleWrite(id)
      if (held?.code !== undefined) await writeRuntime(id)
      // If the card was already settled while its platform send was in-flight,
      // immediately run settledEdits now that `messageId` is recorded so IM does
      // not keep showing a stale "needs approval" card. Keep `inFlightCards` set
      // until after settledEdits so concurrent `settleGone()` cannot prune first.
      const updated = held ?? entries.at(-1)
      if (updated?.answer !== undefined && updated.edited !== true && updated.messageId !== undefined) {
        const conn = connections()[id]
        if (conn !== undefined) await settledEdits(conn)
      }
    } finally {
      inFlightCards.delete(flightKey)
    }
  }
  const unmarkCard = async (id, cardKey, chatKey) => {
    inFlightCards.delete(inFlightCardKey(id, cardKey, chatKey))
    const data = await dataOf(id)
    const entries = data.cards[cardKey]
    if (entries === undefined) return
    const kept = entries.filter(entry => entry.chatKey !== chatKey)
    if (kept.length === entries.length) return
    if (kept.length === 0) delete data.cards[cardKey]
    else data.cards[cardKey] = kept
    scheduleWrite(id)
  }
  const settleCard = async (id, cardKey, answer) => {
    const data = await dataOf(id)
    const entries = data.cards[cardKey]
    if (entries === undefined) return
    for (const entry of entries) entry.answer ??= answer
    scheduleWrite(id)
  }
  // What was sent to a chat, by the ids the platform gave back: a quoted reply
  // names one of those ids, and the Bot has to see the message it answers. A
  // long reply goes out as several platform messages with an id each, so a
  // platform that reports them gets one entry per part — quoting a later chunk
  // then shows that chunk, not the start of the reply. The reply can come long
  // after the send, so this lives in the runtime file.
  const rememberSent = async (id, chatKey, text, sent) => {
    const parts = Array.isArray(sent?.parts) && sent.parts.length > 0
      ? sent.parts
      : [{ ids: [sent?.messageId, ...(Array.isArray(sent?.ids) ? sent.ids : [])], text }]
    const at = Date.now()
    const entries = []
    for (const part of parts) {
      const ids = []
      for (const value of Array.isArray(part?.ids) ? part.ids : []) {
        const one = String(value ?? '').trim().slice(0, SENT_ID_LEN)
        if (one !== '' && !ids.includes(one)) ids.push(one)
        if (ids.length >= SENT_ID_LIMIT) break
      }
      const body = String(part?.text ?? '').slice(0, SENT_TEXT_LIMIT).trim()
      if (ids.length === 0 || body === '') continue
      entries.push({ ids, text: body, at })
    }
    if (entries.length === 0) return
    const data = await dataOf(id)
    const kept = data.sent[chatKey] ?? []
    data.sent[chatKey] = [...kept, ...entries].slice(-SENT_KEEP)
    capSentStore(data.sent)
    scheduleWrite(id)
  }
  // The text a quoted reply answers: the first of its ids that names a message
  // this chat sent, else the text the platform kept of that message. An id only
  // ever matches a message this connection actually sent there, so a wrong one
  // cannot pull in another chat's text.
  const quotedText = async (conn, chatKey, quote) => {
    const ids = (Array.isArray(quote?.ids) ? quote.ids : [])
      .map(value => String(value ?? '').trim()).filter(value => value !== '')
    if (ids.length > 0) {
      const data = await dataOf(conn.id)
      const entries = data.sent[chatKey] ?? []
      for (const id of ids) {
        const found = entries.find(entry => entry.ids.includes(id))
        if (found !== undefined) return found.text
      }
    }
    return typeof quote?.text === 'string' ? quote.text.trim() : ''
  }
  // Several answers in a row look alike; the quoted message is what tells the
  // Bot which one the user means. Shown as a Markdown quote ahead of the reply.
  const composeQuoted = (body, quoted) => {
    const full = String(quoted).trim()
    const shown = full.length > QUOTE_LIMIT ? `${full.slice(0, QUOTE_LIMIT)}…` : full
    const head = shown === ''
      ? text('quoteMissing')
      : `${text('quoteEarlier')}\n${shown.split('\n').map(line => (line === '' ? '>' : `> ${line}`)).join('\n')}`
    return body === '' ? head : `${head}\n\n${body}`
  }

  // ------------------------------------------------------------- connections
  const connections = () => (state.im ??= { connections: {} }).connections
  const adaptersFor = () => Object.keys(adapters)
  const hasSecrets = conn => Object.values(conn.secrets ?? {}).every(name => rt.secretValue(name) !== undefined)
  const fieldsOf = (conn) => {
    const fields = { ...conn.settings }
    for (const [key, name] of Object.entries(conn.secrets ?? {})) fields[key] = rt.secretValue(name)
    return fields
  }
  // The reason a request failed, with the chain under it: `fetch failed` alone
  // hides the DNS, TLS or connection error that the user needs (#1120).
  const reasonOf = (error) => {
    const parts = []
    for (let at = error, depth = 0; at !== undefined && at !== null && depth < 4; at = at.cause, depth += 1) {
      const text = typeof at === 'string' ? at : at?.message
      if (typeof text === 'string' && text.trim() !== '' && !parts.includes(text.trim())) parts.push(text.trim())
    }
    return parts.length === 0 ? 'The connection failed' : parts.join(': ')
  }

  // The reason can quote the request URL, and a platform URL carries the token:
  // keep the secret field values, also as they appear in a URL, out of the text before it
  // reaches the UI or the log.
  const scrub = (text, fields, platform) => {
    let out = text
    for (const field of platform.fields) {
      const value = fields[field.key]
      if (!field.secret || typeof value !== 'string' || value.length < 4) continue
      for (const form of new Set([value, encodeURIComponent(value)])) out = out.split(form).join('***')
    }
    return out
  }
  const checkAccount = async (platform, fields, env) => {
    try {
      return await adapters[platform.id].check(fields, env)
    } catch (error) {
      throw new Error(scrub(rt.redactSecrets(reasonOf(error)), fields, platform))
    }
  }

  const envFor = async (conn, runtime) => ({
    fetch: boundedFetch(),
    WebSocket: globalThis.WebSocket,
    config: rt.config.im?.[conn.platform],
    runtime: runtime ?? await runtimeEnv(conn.id),
    log: { warn: (template, ...args) => rt.warn(template, ...args) },
    uploadFile: async (sessionId, file) => {
      const uploads = ctx.get?.('fileUploads')
      if (typeof uploads?.uploadStream !== 'function') throw new Error('no upload service')
      const data = file.data?.[Symbol.asyncIterator] !== undefined ? file.data : (async function* () { yield file.data })()
      const value = await uploads.uploadStream({ sessionId, data, name: file.name })
      return value.receiptId
    },
  })

  // ------------------------------------------------------------------ send out
  /** @type {Map<string, {handle:any, queues:Map<string, {jobs:any[], retry?:any}>}>} */
  const runners = new Map()
  const statuses = new Map()
  /** @type {Map<string, Map<string, {state:string, error?:string, at:number}>>} */
  const sendStatuses = new Map()
  const failedSends = new Map()
  const pendingSends = new Map()
  const outboundWork = new Set()
  const trackOutbound = (work) => {
    outboundWork.add(work)
    const done = () => { outboundWork.delete(work) }
    work.then(done, done)
    return work
  }
  const imWhenIdle = async () => {
    // Dispatch and drains can add work on a different chat while we wait.
    do {
      await Promise.allSettled(outboundWork)
    } while (outboundWork.size > 0)
  }
  const clearSendRetry = (queue) => {
    if (queue.retry === undefined) return
    clearTimeout(queue.retry.timer)
    queue.retry.resolve()
    queue.retry = undefined
  }
  const setPendingSend = (id, chatKey, entry) => {
    let chats = pendingSends.get(id)
    if (chats === undefined) pendingSends.set(id, chats = new Map())
    chats.set(chatKey, entry)
  }
  const clearPendingSend = (id, chatKey, entry) => {
    if (entry === undefined) return
    const chats = pendingSends.get(id)
    if (chats?.get(chatKey) === entry) {
      chats.delete(chatKey)
      if (chats.size === 0) pendingSends.delete(id)
    }
    entry.resolve()
  }
  const failedFor = (id, chatKey) => {
    let chats = failedSends.get(id)
    if (chats === undefined) failedSends.set(id, chats = new Map())
    let jobs = chats.get(chatKey)
    if (jobs === undefined) chats.set(chatKey, jobs = [])
    return jobs
  }
  const setStatus = (id, next) => {
    // Adapter errors can echo platform responses that quote the token; keep them out of the UI and logs.
    if (typeof next.error === 'string' && next.error !== '') return statuses.set(id, { ...next, error: rt.redactSecrets(next.error), at: Date.now() })
    return statuses.set(id, { ...next, at: Date.now() })
  }
  const setSendStatus = (id, chatKey, next) => {
    if (next === undefined) {
      const byChat = sendStatuses.get(id)
      if (byChat === undefined) return
      byChat.delete(chatKey)
      if (byChat.size === 0) sendStatuses.delete(id)
      return
    }
    let byChat = sendStatuses.get(id)
    if (byChat === undefined) sendStatuses.set(id, byChat = new Map())
    const error = typeof next.error === 'string' && next.error !== '' ? rt.redactSecrets(next.error) : next.error
    byChat.set(chatKey, { ...next, error, at: Date.now() })
  }
  const combinedStatus = (id) => {
    const adapter = statuses.get(id)
    if (adapter?.state === 'error' || adapter?.state === 'off') return adapter
    const byChat = sendStatuses.get(id)
    if (byChat !== undefined && byChat.size > 0) {
      let picked
      for (const entry of byChat.values()) {
        if (picked === undefined || (picked.state !== 'error' && entry.state === 'error') || (picked.state === entry.state && entry.at > picked.at)) {
          picked = entry
        }
      }
      if (picked !== undefined && (picked.state === 'error' || adapter === undefined || adapter.state === 'ready' || adapter.state === 'connecting')) {
        return picked
      }
    }
    return adapter
  }
  const targetsOf = (conn) => {
    const out = []
    for (const [chatKey, chat] of Object.entries(conn.chats ?? {})) {
      const target = chat.target ?? (chat.kind === 'direct' ? { botId: conn.botId } : undefined)
      out.push({ chatKey, chat, target })
    }
    return out
  }

  // ------------------------------------------------------------ reply origin
  // A reply leaves the app only for the chat that asked for the turn that produced it.
  // An IM message starts a turn carrying the request it came in on; persisted background
  // tasks, cross-Bot dispatches, and group reports carry their `imOrigin` inside
  // `rt.coordDb` (`works`/`calls`, never in public views or Session logs) so post-restart
  // returns still route back to the exact paired & bound origin chat, while mixed or
  // non-IM turns stay strictly inside the app.
  const paired = (conn, senderId) => (conn.paired ?? []).some(entry => entry.id === senderId)
  // Session id → the chat its running turn came from.
  const origins = new Map()
  const mixed = new Set()
  // Sessions whose current turn began with non-IM input; async dispatch/task returns
  // coalesced into the same turn must not retroactively claim IM delivery for it.
  const nonImTurn = new Set()
  // Sessions whose current turn took any non-IM user input, even one joining an IM turn.
  // A live chat keeps answering the IM chat that opened the turn, but a switching or
  // archived part's approval is no longer that chat's alone.
  const nonImInput = new Set()
  // Group member Session → the IM group origin of the pure IM round its current turn took
  // (`{ mixed: true }` once any other input joined). The origin stays on the group relay,
  // so a member whose part starts switching mid-round reads it from here.
  const memberRoundOrigins = new Map()
  // Groups that started a live non-IM (Web/Desktop) round in this process; cleared once
  // the room becomes idle or an IM chat claims it.
  const roomWebRounds = new Set()
  // Coordination work/call ids whose IM origin was tainted/mixed during this process.
  const taintedCoordWorks = new Set()
  const markCoordTainted = (id) => {
    if (!id) return
    taintedCoordWorks.add(id)
    while (taintedCoordWorks.size > TAINTED_COORD_WORKS_MAX) {
      taintedCoordWorks.delete(taintedCoordWorks.values().next().value)
    }
  }
  const readableCoordDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))
  const normalizeCoordImOrigin = (raw) => {
    if (!raw || typeof raw !== 'object') return undefined
    if (raw.mixed === true) return { mixed: true }
    return normalizeImOrigin(raw)
  }
  const extractWorkImOrigin = (work) => {
    if (!work) return undefined
    if (taintedCoordWorks.has(work.workId)) return { mixed: true }
    if (work.imOrigin?.mixed === true || work.meta?.imOriginMixed === true || work.meta?.imOrigin?.mixed === true) {
      return { mixed: true }
    }
    return normalizeCoordImOrigin(work.imOrigin ?? work.meta?.imOrigin)
  }
  const extractCallImOrigin = (call, db) => {
    if (!call) return undefined
    if (taintedCoordWorks.has(call.callId) || (call.childWorkId && taintedCoordWorks.has(call.childWorkId))) {
      return { mixed: true }
    }
    if (call.meta?.imOriginMixed === true || call.meta?.imOrigin?.mixed === true) {
      return { mixed: true }
    }
    const direct = normalizeCoordImOrigin(call.meta?.imOrigin)
    if (direct !== undefined) return direct
    if (db && call.childWorkId) {
      const child = db.getWork(call.childWorkId)
      const fromChild = extractWorkImOrigin(child)
      if (fromChild !== undefined) return fromChild
    }
    return undefined
  }
  const coordImOriginOfTask = (taskId) => {
    const db = readableCoordDb()
    if (!db || !taskId) return undefined
    try {
      for (const wid of [`task:${taskId}`, taskId]) {
        const work = db.getWork(wid)
        if (!work) continue
        const found = extractWorkImOrigin(work)
        if (found !== undefined) return found
      }
    } catch { /* best-effort */ }
    return undefined
  }
  const taskReportImOrigin = (taskId, sourceOrigin) => coordImOriginOfTask(taskId)
    ?? rt.taskById?.(taskId)?.task?.imOrigin ?? normalizeCoordImOrigin(sourceOrigin)
  const coordImOriginOfCall = (replyTo, coordCallId) => {
    const db = readableCoordDb()
    if (!db) return undefined
    try {
      for (const cid of [coordCallId, replyTo]) {
        if (!cid) continue
        const call = db.getCall(cid)
        if (call) {
          const found = extractCallImOrigin(call, db)
          if (found !== undefined) return found
        }
      }
      if (replyTo) {
        const work = db.getWork(replyTo) ?? db.getWorkByRef(replyTo)
        if (work) {
          const found = extractWorkImOrigin(work)
          if (found !== undefined) return found
        }
      }
    } catch { /* best-effort */ }
    return undefined
  }
  const coordImOriginOfRoom = (roomId, botId) => {
    const db = readableCoordDb()
    if (!db || !roomId) return undefined
    try {
      const candidates = db.listWorks({ roomId, activeOnly: true, limit: 100 })
        .filter(w => w.apiRunId === null && w.originKind !== 'request_dedup' && (botId === undefined || w.botId === botId))
      let picked
      for (const work of candidates) {
        const origin = extractWorkImOrigin(work)
        if (origin?.mixed === true) return { mixed: true }
        if (origin === undefined) continue
        if (picked === undefined) picked = origin
        else if (!sameImChat(picked, origin)) return { mixed: true }
      }
      return picked
    } catch {
      return undefined
    }
  }
  const coordWorkImOrigin = (workOrId) => {
    if (!workOrId) return undefined
    if (typeof workOrId === 'object') return extractWorkImOrigin(workOrId)
    const db = readableCoordDb()
    if (!db) return undefined
    try {
      const id = String(workOrId)
      const work = db.getWork(id) ?? db.getWorkByRef(id)
      if (work) return extractWorkImOrigin(work)
      const call = db.getCall(id)
      if (call) return extractCallImOrigin(call, db)
    } catch { /* best-effort */ }
    return undefined
  }
  const taintCoordForSession = (sessionId) => {
    const db = readableCoordDb()
    if (!db || !sessionId) return
    try {
      const work = db.getWorkBySessionId(sessionId)
      if (work && work.kind !== 'foreground') markCoordTainted(work.workId)
    } catch { /* best-effort */ }
  }
  const taintCoordForRoom = (roomId, incomingOrigin) => {
    const db = readableCoordDb()
    if (!db || !roomId) return
    try {
      const works = db.listWorks({ roomId, activeOnly: true, limit: 100 })
        .filter(w => w.apiRunId === null && w.originKind !== 'request_dedup')
      for (const work of works) {
        const origin = extractWorkImOrigin(work)
        if (origin !== undefined && (origin.mixed === true || !sameImChat(origin, incomingOrigin))) {
          markCoordTainted(work.workId)
        }
      }
    } catch { /* best-effort */ }
  }
  const hasCoordNonImRoomWork = (roomId, excludeBotId) => {
    const db = readableCoordDb()
    if (!db || !roomId) return false
    try {
      const works = db.listWorks({ roomId, activeOnly: true, limit: 100 })
        .filter(w => w.apiRunId === null && w.originKind !== 'request_dedup' && w.status !== 'idle')
      return works.some((work) => {
        if (excludeBotId !== undefined && work.botId === excludeBotId) return false
        const origin = extractWorkImOrigin(work)
        return origin === undefined || origin.mixed === true
      })
    } catch {
      return false
    }
  }

  // The target a chat currently points at, as a comparable string. A direct chat falls
  // back to the connection's Bot; an unbound group chat has no target.
  const bindingOf = (conn, chatKey) => {
    const chat = conn?.chats?.[chatKey]
    if (chat === undefined) return undefined
    const target = chat.target ?? (chat.kind === 'direct' ? { botId: conn.botId } : undefined)
    if (target?.botId !== undefined) return `bot:${target.botId}`
    if (target?.roomId !== undefined) return `room:${target.roomId}`
    return undefined
  }
  // Turns that may be a member's late result waking a group up again: wait for the first
  // message of the turn before dropping the chat's origin (see the turn/start handler).
  const pendingReset = new Set()
  const apiOrigins = new Set()
  // Request id of an IM message → the chat it came from, until that message shows up.
  const requests = new Map()
  // Model-facing metadata stays separate from the routable origin and user transcript.
  const requestChannels = new Map()
  const attributionKey = randomBytes(32)
  const consumedRequests = new Set()
  const withheldOrigins = new Map()
  // Private `ask_user` cards withheld from IM delivery, keyed by question id (memory-only).
  const withheldQuestions = new Map()
  const sentQuestions = new Set()
  // IM origin held across a part switch until the resumed/handoff message opens.
  const resumedOrigins = new Map()
  const jobImageBytes = (job) => {
    const data = job?.image?.data ?? job?.file?.data
    if (data === undefined || data === null) return 0
    return typeof data === 'string' ? Buffer.byteLength(data) : Number(data.byteLength ?? data.length ?? 0)
  }
  const trimFailedSends = (id, chatKey) => {
    const list = failedSends.get(id)?.get(chatKey)
    if (list !== undefined) {
      while (list.length > FAILED_SENDS_MAX_PER_CHAT) {
        const dropped = list.shift()
        void Promise.resolve(dropped?.onDrop?.()).catch(() => {})
      }
      if (list.length === 0) {
        failedSends.get(id)?.delete(chatKey)
        if (failedSends.get(id)?.size === 0) failedSends.delete(id)
      }
    }
    let imageBytes = 0
    for (const chats of failedSends.values()) {
      for (const jobs of chats.values()) {
        for (const job of jobs) imageBytes += jobImageBytes(job)
      }
    }
    if (imageBytes <= FAILED_IMAGE_BYTES_MAX) return
    for (const [connId, chats] of failedSends.entries()) {
      for (const [key, jobs] of chats.entries()) {
        for (let i = 0; i < jobs.length && imageBytes > FAILED_IMAGE_BYTES_MAX;) {
          const bytes = jobImageBytes(jobs[i])
          if (bytes === 0) { i += 1; continue }
          const [dropped] = jobs.splice(i, 1)
          imageBytes -= bytes
          void Promise.resolve(dropped?.onDrop?.()).catch(() => {})
        }
        if (jobs.length === 0) chats.delete(key)
      }
      if (chats.size === 0) failedSends.delete(connId)
    }
  }
  const setWithheldOrigin = (sessionId, value) => {
    withheldOrigins.delete(sessionId)
    withheldOrigins.set(sessionId, value)
    while (withheldOrigins.size > WITHHELD_ORIGINS_MAX) withheldOrigins.delete(withheldOrigins.keys().next().value)
  }
  const channelNameOfConnection = (conn) => {
    if (conn?.platform === 'feishu') {
      return conn.settings?.domain === 'lark' ? 'Lark' : 'Feishu'
    }
    return imPlatform(conn?.platform)?.name
  }
  const channelNameOfPlatform = (platformId) => {
    if (platformId === 'feishu') {
      const domains = new Set(Object.values(connections())
        .filter(conn => conn.platform === 'feishu' && conn.enabled !== false)
        .map(conn => conn.settings?.domain === 'lark' ? 'lark' : 'feishu'))
      if (domains.size === 1) return domains.has('lark') ? 'Lark' : 'Feishu'
    }
    return imPlatform(platformId)?.name
  }
  const imAttribution = (conn, msg, chat) => {
    const label = (value, ids) => {
      const shown = inlineUntrusted(value, 100)
      return shown === '' || ids.some(id => shown === inlineUntrusted(id, 100)) ? '' : shown
    }
    const alias = (kind, id) => createHmac('sha256', attributionKey).update(JSON.stringify([conn.id, kind, id])).digest('hex').slice(0, 12)
    const pairedName = conn.paired?.find(peer => peer.id === msg.sender.id)?.name
    const senderIds = [msg.sender.id]
    const sender = label(pairedName, senderIds) || label(msg.sender.name, senderIds) || `participant ${alias('sender', msg.sender.id)}`
    if (msg.chat.kind !== 'group') return `Sender ${JSON.stringify(sender)} in a direct chat.`
    const groupIds = [msg.chat.key, msg.sender.id, ...(conn.paired ?? []).map(peer => peer.id)]
    const group = label(chat.title, groupIds) || `group ${alias('chat', msg.chat.key)}`
    return `Sender ${JSON.stringify(sender)} in group chat ${JSON.stringify(group)}.`
  }
  const rememberRequestChannel = (requestId, conn, attribution) => {
    const channel = channelNameOfConnection(conn)
    if (typeof requestId !== 'string') return
    requestChannels.delete(requestId)
    requestChannels.set(requestId, { channel, attribution })
    while (requestChannels.size > REQUESTS_MAX) requestChannels.delete(requestChannels.keys().next().value)
  }
  rt.imPromptAttribution = requestId => requestChannels.get(requestId)?.attribution
  const platformOfOrigin = connId => fresh(connId)?.platform
  const markWithheldOrigin = (sessionId, reason, platform) => {
    if (!withheldOrigins.has(sessionId)) setWithheldOrigin(sessionId, { reason, platform })
  }
  const holdImOrigin = (sessionId) => {
    if (sessionId === undefined || mixed.has(sessionId)) return undefined
    const entry = origins.get(sessionId)
    if (entry === undefined) return undefined
    const token = randomUUID()
    resumedOrigins.set(token, { ...entry, activeOn: sessionId })
    while (resumedOrigins.size > RESUMED_ORIGINS_MAX) resumedOrigins.delete(resumedOrigins.keys().next().value)
    return token
  }
  const captureImOrigin = (sessionId) => {
    if (sessionId === undefined || mixed.has(sessionId)) return undefined
    return normalizeImOrigin(origins.get(sessionId))
  }
  const originFromSaved = (entry) => {
    if (entry?.mixed === true) return undefined
    if (entry?.connId === undefined || entry?.chatKey === undefined) return undefined
    const conn = Object.values(connections()).find(item => item.id === entry.connId)
    if (conn === undefined || !runners.has(conn.id)) return undefined
    if (entry.senderId !== undefined && !paired(conn, entry.senderId)) return undefined
    const chat = conn.chats?.[entry.chatKey]
    if (chat === undefined) return undefined
    if (entry.binding === undefined || bindingOf(conn, entry.chatKey) !== entry.binding) return undefined
    return { conn, chatKey: entry.chatKey, chat }
  }
  const peekImOrigin = (sessionId, token) => {
    const entry = token === undefined ? undefined : resumedOrigins.get(token)
    if (entry === undefined) return
    claimOrigin(sessionId, entry.connId, entry.chatKey, entry.senderId, entry.binding)
    if (!mixed.has(sessionId)) entry.activeOn = sessionId
  }
  const dropImOrigin = (token) => {
    if (token !== undefined) resumedOrigins.delete(token)
  }
  const detachHeldOrigin = (sessionId) => {
    for (const held of resumedOrigins.values()) if (held.activeOn === sessionId) held.activeOn = undefined
  }
  const claimOrigin = (sessionId, connId, chatKey, senderId, binding) => {
    if (sessionId === undefined || connId === undefined) return
    if (apiOrigins.has(sessionId)) {
      markWithheldOrigin(sessionId, 'API turn cannot claim an IM origin', platformOfOrigin(connId))
      return
    }
    if (mixed.has(sessionId)) {
      markWithheldOrigin(sessionId, 'turn origin was dropped or mixed', platformOfOrigin(connId))
      return
    }
    const previous = origins.get(sessionId)
    if (previous !== undefined && (previous.connId !== connId || previous.chatKey !== chatKey || previous.senderId !== senderId)) {
      dropOrigin(sessionId)
      return
    }
    for (const [token, held] of resumedOrigins) {
      if (held.activeOn === sessionId && (held.connId !== connId || held.chatKey !== chatKey || held.senderId !== senderId)) {
        resumedOrigins.delete(token)
      }
    }
    let bound = binding
    if (bound === undefined) {
      const conn = Object.values(connections()).find(item => item.id === connId)
      bound = conn === undefined ? undefined : bindingOf(conn, chatKey)
    }
    origins.set(sessionId, { connId, chatKey, senderId, binding: bound, at: Date.now() })
    const claimedRoom = rt.roomOf(sessionId)
    if (claimedRoom !== undefined) roomWebRounds.delete(claimedRoom.id)
  }
  const forgetHeldOrigins = (sessionId) => {
    for (const [token, held] of resumedOrigins) if (held.activeOn === sessionId) resumedOrigins.delete(token)
  }
  const dropOrigin = (sessionId, missingRequestPlatform) => {
    const origin = origins.get(sessionId)
    if (missingRequestPlatform !== undefined) markWithheldOrigin(sessionId, 'unknown IM request', missingRequestPlatform)
    else if (origin !== undefined) markWithheldOrigin(sessionId, 'turn origin was dropped or mixed', platformOfOrigin(origin.connId))
    origins.delete(sessionId)
    mixed.add(sessionId)
    forgetHeldOrigins(sessionId)
    taintCoordForSession(sessionId)
    const droppedRoom = rt.roomOf(sessionId)
    if (droppedRoom !== undefined) taintCoordForRoom(droppedRoom.id, undefined)
  }
  const resetOrigin = (sessionId) => {
    apiOrigins.delete(sessionId)
    origins.delete(sessionId)
    mixed.delete(sessionId)
    nonImTurn.delete(sessionId)
    nonImInput.delete(sessionId)
    memberRoundOrigins.delete(sessionId)
    withheldOrigins.delete(sessionId)
  }
  const warnWithheldOrigin = (sessionId, turn) => {
    const withheld = withheldOrigins.get(sessionId)
    if (withheld?.warned === true) return
    const origin = origins.get(sessionId)
    if (withheld === undefined && origin === undefined) return
    const reason = withheld?.reason ?? 'IM origin is no longer routable'
    const platform = withheld?.platform ?? platformOfOrigin(origin?.connId)
    setWithheldOrigin(sessionId, { reason, platform, warned: true })
    rt.warn('ds-bot: IM reply withheld: %s (session=%s turn=%s source=%s)', reason, sessionId,
      Number.isInteger(turn) ? turn : 'unknown', imPlatform(platform)?.id ?? 'unknown')
  }
  const withheldReasonCode = (reason) => {
    if (reason === 'unknown IM request') return 'unknown-request'
    if (reason === 'API turn cannot claim an IM origin') return 'api-turn'
    if (reason === 'IM origin is no longer routable') return 'unroutable'
    return 'mixed-origin'
  }
  const pruneQuestionImState = () => {
    const openIds = new Set(Object.values(state.questions ?? {}).map(question => question?.id).filter(Boolean))
    for (const id of withheldQuestions.keys()) if (!openIds.has(id)) withheldQuestions.delete(id)
    for (const id of sentQuestions) if (!openIds.has(id)) sentQuestions.delete(id)
  }
  const questionImWithheld = (sessionId, question) => {
    if (question === undefined || typeof question.id !== 'string' || question.id === '') return undefined
    if (rt.groupOwners.has(sessionId) || sentQuestions.has(question.id)) return undefined
    const cached = withheldQuestions.get(question.id)
    if (cached !== undefined) return cached
    if (cardOrigin(sessionId, question) !== undefined) return undefined
    const withheld = withheldOrigins.get(sessionId)
    const liveOrigin = origins.get(sessionId)
    if (withheld === undefined && liveOrigin === undefined) return undefined
    const reason = withheld?.reason ?? 'IM origin is no longer routable'
    const rawPlatform = withheld?.platform ?? platformOfOrigin(liveOrigin?.connId)
    const platform = imPlatform(rawPlatform)?.id
    const entry = {
      reason: withheldReasonCode(reason),
      ...(platform !== undefined ? { platform } : {}),
    }
    withheldQuestions.set(question.id, entry)
    return entry
  }
  const recordWithheldQuestions = () => {
    pruneQuestionImState()
    for (const [sessionId, question] of Object.entries(state.questions ?? {})) {
      if (questionImWithheld(sessionId, question) !== undefined) {
        warnWithheldOrigin(sessionId, turnWork.get(sessionId)?.turn)
      }
    }
  }
  const clearImOrigin = (sessionId) => {
    resetOrigin(sessionId)
    detachHeldOrigin(sessionId)
    const room = rt.roomOf(sessionId)
    if (room !== undefined) roomWebRounds.delete(room.id)
  }
  const clearRoomWebRound = (roomId) => {
    if (roomId !== undefined) roomWebRounds.delete(roomId)
  }
  const taintRoomImOrigin = (roomId, incomingOrigin) => {
    const room = rt.roomOf(roomId)
    if (room === undefined) return
    taintCoordForRoom(room.id, incomingOrigin)
    const roomSid = rt.sessionOfRoom(room)
    const live = origins.get(roomSid)
    if (live !== undefined) {
      if (!sameImChat(live, incomingOrigin)) {
        dropOrigin(roomSid)
        roomWebRounds.add(room.id)
      }
    } else {
      roomWebRounds.add(room.id)
    }
  }
  const hasActiveWebWork = (room, excludeSessionId) => {
    if (room === undefined) return false
    if (rt.roomActive?.(room.id) === true) return true
    if (!roomWebRounds.has(room.id)) return false
    const excludeBotId = excludeSessionId === undefined ? undefined : rt.groupOwners.get(excludeSessionId)?.botId
    const hasNonImRoomTask = (botId) => (rt.botOf(botId)?.tasks ?? [])
      .some(task => task && task.roomId === room.id && ['running', 'waiting_work', 'waiting_approval'].includes(task.status) && task.imOrigin === undefined)
    const roomMidTurn = rt.live.get(rt.sessionOfRoom(room))?.turn !== undefined
    const working = (roomMidTurn && (rt.roomInbox?.get(room.id)?.length ?? 0) > 0)
      || rt.roomBatchPending?.(room.id) === true
      || hasCoordNonImRoomWork(room.id, excludeBotId)
      || (rt.workingInRoom?.(room) ?? []).some((entry) => {
        const id = entry.bot?.id
        if (id === undefined || id === excludeBotId) return false
        const sid = room.sessions?.[id]
        const liveTurn = sid !== undefined && (rt.live.get(sid)?.turn !== undefined || rt.live.get(sid)?.retrying === true)
        const liveSub = sid !== undefined && rt.hasSubagents?.(sid) === true
        return liveTurn || liveSub || hasNonImRoomTask(id)
      })
      || (excludeSessionId !== undefined && (rt.hasSubagents?.(excludeSessionId) === true || (excludeBotId !== undefined && hasNonImRoomTask(excludeBotId))))
      || [...rt.groupOwners].some(([id, owner]) => owner.roomId === room.id && id !== excludeSessionId
        && (rt.live.get(id)?.turn !== undefined || rt.live.get(id)?.retrying === true))
      || [...(rt.switchJobs?.() ?? [])].some(job => job.roomId === room.id && job.botId !== excludeBotId)
    if (!working) roomWebRounds.delete(room.id)
    return working
  }
  /**
   * The connection and chat a Session's replies go to, or undefined when nothing may
   * leave: no origin, its connection gone, its chat gone, the user who asked no longer
   * paired, or the chat no longer pointing at the target whose turn asked. A card goes
   * out on this connection alone.
   */
  const originOf = (sessionId) => {
    const entry = sessionId === undefined ? undefined : origins.get(sessionId)
    if (entry === undefined) return undefined
    const conn = Object.values(connections()).find(item => item.id === entry.connId)
    if (conn === undefined || !runners.has(conn.id)) return undefined
    if (entry.senderId !== undefined && !paired(conn, entry.senderId)) return undefined
    const chat = conn.chats?.[entry.chatKey]
    if (chat === undefined) return undefined
    // The chat may have been unbound or pointed at another Bot or group while the work
    // it started keeps running; that work's late lines must not follow the old origin.
    if (entry.binding === undefined || bindingOf(conn, entry.chatKey) !== entry.binding) return undefined
    return { conn, chatKey: entry.chatKey, chat, senderId: entry.senderId, binding: entry.binding }
  }
  rt.roomHasImOrigin = roomId => originOf(rt.roomOf(roomId)?.sessionId ?? roomId) !== undefined
  const cardOrigin = (sessionId, card) => {
    const owner = rt.groupOwners.get(sessionId)
    if (owner === undefined) {
      if (mixed.has(sessionId)) return undefined
      return card.imOrigin === undefined ? originOf(sessionId) : originFromSaved(card.imOrigin)
    }
    const roomSid = rt.roomOf(owner.roomId)?.sessionId ?? owner.roomId
    if (mixed.has(roomSid)) return undefined
    return originFromSaved(card.imOrigin)
  }
  const canAnswerCard = (sessionId, card, conn, chat) => {
    if (!rt.groupOwners.has(sessionId) && card.imOrigin === undefined) return true
    const origin = cardOrigin(sessionId, card)
    return origin !== undefined && origin.conn.id === conn.id && origin.chatKey === chat.key
  }
  const rememberRequest = (requestId, conn, chatKey, senderId, { roomCardOrigin, sessionId, attribution } = {}) => {
    // The binding is captured when the message arrives, not when it is admitted: a chat
    // rebound while the message waits in the queue still answers the target that asked.
    // `sessionId` lets the card-answer durability pre-check scan the right session
    // even after the answered question or view has left the state.
    rememberRequestChannel(requestId, conn, attribution)
    requests.set(requestId, { connId: conn.id, chatKey, senderId, binding: bindingOf(conn, chatKey), at: Date.now(), ...(roomCardOrigin === undefined ? {} : { roomCardOrigin }), ...(sessionId === undefined ? {} : { sessionId }) })
    while (requests.size > REQUESTS_MAX) requests.delete(requests.keys().next().value)
  }
  const restoreCardRoomOrigin = (sessionId, saved) => {
    const owner = rt.groupOwners.get(sessionId)
    if (owner === undefined || saved === undefined) return
    const room = rt.roomOf(owner.roomId)
    if (room === undefined) return
    const roomSid = rt.sessionOfRoom(room)
    if (originFromSaved(saved) === undefined || saved.binding !== `room:${room.id}`) {
      dropOrigin(roomSid)
      return
    }
    if (nonImTurn.has(sessionId)) {
      dropOrigin(roomSid)
      return
    }
    const live = origins.get(roomSid)
    if (live === undefined && !mixed.has(roomSid) && !hasActiveWebWork(room, sessionId)) {
      claimOrigin(roomSid, saved.connId, saved.chatKey, saved.senderId, saved.binding)
    } else if (live !== undefined && !sameImChat(live, saved)) {
      dropOrigin(roomSid)
    }
  }
  // The Session a Bot writes into now, for a card that carries no Session of its own.
  const chatOfBot = botId => rt.botOf(botId) === undefined ? undefined : rt.chatOf(botId)
  const isArchivedOrSwitchingSession = (sid) => typeof sid === 'string' && sid !== ''
    && (rt.pastOwners?.has(sid) === true || rt.own?.(state?.switching, sid) !== undefined)

  const isArchivedOrSwitchingApproval = (entry) => {
    if (!entry) return false
    const raw = entry.id === undefined ? undefined : rt.approvalById?.(entry.id)
    if (entry.archived === true || raw?.archived === true) return true
    const ownerSid = entry.ownerSessionId ?? raw?.ownerSessionId ?? entry.sessionId
    return isArchivedOrSwitchingSession(ownerSid) || isArchivedOrSwitchingSession(entry.sessionId)
  }

  const verifiedApprovalOrigin = (entry, origin) => {
    if (origin === undefined) return undefined
    if (entry.taskId === undefined) {
      const expectedBinding = entry.roomId !== undefined
        ? `room:${entry.roomId}`
        : (entry.botId !== undefined ? `bot:${entry.botId}` : undefined)
      if (expectedBinding !== undefined && bindingOf(origin.conn, origin.chatKey) !== expectedBinding) {
        return undefined
      }
    }
    return origin
  }

  // Historical (`pastOwners`) and switching (`state.switching`) segment approvals may only
  // route to the live IM origin of a turn that took no non-IM input, or to the single pure
  // IM origin of the still running Work that holds this approval's own open wait. They never
  // guess a Work by Session id: a finished or waiting Work's old chat must not receive a
  // later desktop turn's card, and a turn with desktop input is not the chat's alone.
  const archivedApprovalOrigin = (entry) => {
    const raw = entry.id === undefined ? undefined : rt.approvalById?.(entry.id)
    const ownerSid = entry.ownerSessionId ?? raw?.ownerSessionId ?? entry.sessionId
    const sessionIds = [...new Set([entry.sessionId, ownerSid, ...(raw?.lineageSessionIds ?? [])].filter(sid => typeof sid === 'string' && sid !== ''))]
    if (sessionIds.some(sid => mixed.has(sid) || apiOrigins.has(sid) || nonImTurn.has(sid) || nonImInput.has(sid))) return undefined
    for (const sid of sessionIds) {
      const live = verifiedApprovalOrigin(entry, originOf(sid))
      if (live !== undefined) return live
    }
    for (const sid of sessionIds) {
      const round = memberRoundOrigins.get(sid)
      if (round === undefined) continue
      if (round.mixed === true || entry.roomId === undefined || round.roomId !== entry.roomId) return undefined
      const room = rt.roomOf(round.roomId)
      const roomSid = room === undefined ? undefined : rt.sessionOfRoom(room)
      if (roomSid === undefined || mixed.has(roomSid) || apiOrigins.has(roomSid) || nonImTurn.has(roomSid) || roomWebRounds.has(room.id)) return undefined
      const relay = origins.get(roomSid)
      if (relay !== undefined && !sameImChat(relay, round.origin)) return undefined
      return verifiedApprovalOrigin(entry, originFromSaved(round.origin))
    }
    if (entry.id === undefined) return undefined
    const db = readableCoordDb()
    if (!db) return undefined
    try {
      const waits = db.listWaits({ kind: 'approval', status: 'open', targetId: `approval:${entry.id}`, limit: 2 })
        .filter(wait => wait?.meta?.approvalId === entry.id && typeof wait.workId === 'string')
      if (waits.length !== 1) return undefined
      const [wait] = waits
      if (raw?.coordWait?.workId !== undefined && raw.coordWait.workId !== wait.workId) return undefined
      const work = db.getWork(wait.workId)
      // Only a Work still running the turn that asked owns its approval's delivery. An idle
      // foreground row says nothing about the turn: an IM turn there claims its Session's
      // live origin above.
      if (!work || work.status !== 'running') return undefined
      if (work.apiRunId) return undefined
      if (work.kind === 'foreground' && !sessionIds.includes(work.sessionId)) return undefined
      const saved = extractWorkImOrigin(work)
      if (saved === undefined || saved.mixed === true) return undefined
      return verifiedApprovalOrigin(entry, originFromSaved(saved))
    } catch {
      return undefined
    }
  }

  // A card answered here continues that turn: its replies belong to this chat too.
  // Only approvals that belong directly to this chat's bound target claim it; approvals
  // forwarded from a background task, archived/switching segment, or a dispatched group report
  // must never claim an unrelated foreground Web or IM turn on this Bot.
  const shouldClaimApprovalChat = (conn, chat, entry) => {
    if (entry === undefined || entry.taskId !== undefined || isArchivedOrSwitchingApproval(entry)) return false
    const target = conn.chats?.[chat.key]?.target ?? (chat.kind === 'direct' ? { botId: conn.botId } : undefined)
    if (target === undefined) return false
    if (target.roomId !== undefined) return entry.roomId === target.roomId
    return entry.roomId === undefined && entry.botId === target.botId
  }
  const approvalOrigin = (entry) => {
    if (isArchivedOrSwitchingApproval(entry)) return archivedApprovalOrigin(entry)
    const raw = entry.id === undefined ? undefined : rt.approvalById?.(entry.id)
    const ownerSid = entry.ownerSessionId ?? raw?.ownerSessionId ?? entry.sessionId
    if (entry.taskId !== undefined) {
      const coordOrigin = coordImOriginOfTask(entry.taskId)
      if (coordOrigin?.mixed === true) return undefined
      const task = rt.taskById?.(entry.taskId)?.task
      const savedTaskOrigin = coordOrigin ?? task?.imOrigin
      if (savedTaskOrigin !== undefined) return originFromSaved(savedTaskOrigin)
      if (entry.roomId !== undefined && task?.dispatchApprovalOrigin !== undefined) {
        const roomSid = rt.roomOf(entry.roomId)?.sessionId ?? entry.roomId
        if (mixed.has(roomSid)) return undefined
        const saved = task.dispatchApprovalOrigin
        const liveReport = coordImOriginOfRoom(entry.roomId, entry.botId) ?? rt.roomReportImOrigin?.(entry.roomId, entry.botId)
        if (liveReport?.mixed !== true && sameImOrigin(liveReport, saved)) {
          return originFromSaved(saved)
        }
      }
      return undefined
    }
    if (entry.roomId !== undefined) {
      const room = rt.roomOf(entry.roomId)
      const currentMemberSid = room?.sessions?.[entry.botId]
      if (ownerSid !== undefined && currentMemberSid !== undefined && ownerSid !== currentMemberSid) {
        return archivedApprovalOrigin(entry)
      }
      const roomSid = room?.sessionId ?? entry.roomId
      if (mixed.has(roomSid)) return undefined
      const coordRoom = coordImOriginOfRoom(entry.roomId, entry.botId)
      if (coordRoom?.mixed === true) return undefined
      return originOf(roomSid) ?? originFromSaved(coordRoom ?? rt.roomReportImOrigin?.(entry.roomId, entry.botId))
    }
    const currentChat = chatOfBot(entry.botId)
    if (ownerSid !== undefined && currentChat !== undefined && ownerSid !== currentChat) {
      return archivedApprovalOrigin(entry)
    }
    return originOf(currentChat)
  }
  const claimChat = (conn, chat, senderId) => {
    const target = conn.chats?.[chat.key]?.target ?? (chat.kind === 'direct' ? { botId: conn.botId } : undefined)
    const sessionId = target?.roomId !== undefined ? (rt.roomOf(target.roomId)?.sessionId ?? target.roomId) : chatOfBot(target?.botId)
    claimOrigin(sessionId, conn.id, chat.key, senderId)
  }

  const failClass = (error) => {
    if (error?.permanent === true) return 'permanent'
    if (error?.unknown === true || error?.stopped === true) return 'drop'
    // An adapter's explicit permanent === false verdict overrides the generic 4xx
    // status heuristic (e.g. a QQ 401 after refresh propagation delay or a 408).
    if (error?.permanent === false) return 'retry'
    if (typeof error?.status === 'number' && error.status >= 400 && error.status < 500 && error.status !== 429) return 'permanent'
    return 'retry'
  }

  const enqueue = (conn, chatKey, job) => {
    const runner = runners.get(conn.id)
    if (runner === undefined) {
      void Promise.resolve(job.onDrop?.()).catch(() => {})
      return
    }
    let queue = runner.queues.get(chatKey)
    if (queue === undefined) runner.queues.set(chatKey, queue = { jobs: [] })
    job.attempts = 0
    queue.jobs.push(job)
    if (!queue.draining && queue.jobs.length === 1) void drain(conn, chatKey)
  }
  const failMessage = error => String(error?.message ?? error).slice(0, 300)
  const retainFailed = (id, chatKey, job, errorText, insertBefore) => {
    const list = failedFor(id, chatKey)
    const idx = insertBefore !== undefined ? list.indexOf(insertBefore) : -1
    if (idx !== -1) list.splice(idx, 0, job)
    else list.push(job)
    trimFailedSends(id, chatKey)
    setSendStatus(id, chatKey, { state: 'error', error: errorText })
  }
  const clearSettledSendStatus = (id, chatKey, runner, settled) => {
    if (connections()[id] === undefined || (failedSends.get(id)?.get(chatKey)?.length ?? 0) > 0) return
    const current = runners.get(id)
    const activeDone = !runner.stopped && current === runner
    const waiterDone = settled?.waiter !== undefined && current === settled.waiter.runner && (current.queues.get(chatKey)?.jobs.length ?? 0) === 0
    if (activeDone || waiterDone) setSendStatus(id, chatKey, undefined)
  }
  const drainQueue = async (conn, chatKey) => {
    const runner = runners.get(conn.id)
    const queue = runner?.queues.get(chatKey)
    // A reserved slot has no handle until connect() lands; start() re-kicks
    // anything queued in the meantime.
    if (runner?.handle === undefined || queue === undefined || queue.draining) return
    // Only a platform that hands back a quoted reply (the adapter's `quote`
    // flag, weixin today) needs what it sent kept; elsewhere the reply text
    // would sit in the runtime file and never be read.
    const remembersSent = adapters[conn.platform]?.quote === true
    clearSendRetry(queue)
    queue.draining = true
    try {
      while (!runner.stopped && queue.jobs.length > 0) {
        const prior = pendingSends.get(conn.id)?.get(chatKey)
        if (prior !== undefined) {
          await prior.promise
          continue
        }
        const job = queue.jobs[0]
        if (typeof job.beforeSend === 'function' && !job.beforeSend()) {
          queue.jobs.shift()
          await Promise.resolve(job.onDrop?.()).catch(() => {})
          continue
        }
        queue.sending = true
        let sent
        try {
          if (job.image !== undefined) {
            if (typeof runner.handle.sendImage !== 'function') {
              throw Object.assign(new Error('This IM platform cannot send images'), { permanent: true })
            }
            sent = await runner.handle.sendImage(job.chat, job.image)
          } else if (job.file !== undefined) {
            if (typeof runner.handle.sendFile !== 'function') {
              throw Object.assign(new Error('This IM platform cannot send files'), { permanent: true })
            }
            sent = await runner.handle.sendFile(job.chat, job.file)
          } else {
            sent = await runner.handle.send(job.chat, job)
          }
        } catch (error) {
          queue.sending = false
          // A partial send (e.g. WeChat accepted earlier chunks before one failed)
          // carries the delivered parts on the error. Remember them so quoting a
          // delivered message still works, without treating the send as successful.
          if (remembersSent && Array.isArray(error?.parts) && error.parts.length > 0) {
            await rememberSent(conn.id, chatKey, job.text, { parts: error.parts }).catch(e => rt.warn('ds-bot: im partial sent message not remembered: %s', e))
          }
          const settled = queue.stoppedSend
          queue.stoppedSend = undefined
          const how = failClass(error)
          if (runner.stopped || connections()[conn.id] === undefined) {
            queue.jobs.shift()
            const waiter = settled?.waiter
            const replay = waiter !== undefined && !waiter.runner.stopped && runners.get(conn.id) === waiter.runner ? waiter : undefined
            if (connections()[conn.id] === undefined || stopped || how === 'drop') {
              await Promise.resolve(job.onDrop?.()).catch(() => {})
              clearSettledSendStatus(conn.id, chatKey, runner, settled)
              clearPendingSend(conn.id, chatKey, settled)
            } else if (replay !== undefined) {
              let nextQueue = replay.runner.queues.get(chatKey)
              if (nextQueue === undefined) replay.runner.queues.set(chatKey, nextQueue = { jobs: [] })
              job.attempts = 0
              nextQueue.jobs.unshift(job)
              clearPendingSend(conn.id, chatKey, settled)
              if (!nextQueue.draining) void drain(replay.conn, chatKey)
            } else {
              retainFailed(conn.id, chatKey, job, failMessage(error), settled?.firstRetained ?? queue.firstRetained)
              clearPendingSend(conn.id, chatKey, settled)
            }
            break
          }
          if (how === 'retry') {
            job.attempts += 1
            if (job.attempts < SEND_ATTEMPTS) {
              const backoff = Math.min(RETRY_MS * 2 ** (job.attempts - 1), RETRY_MAX_MS)
              const asked = Number(error?.retryAfter) > 0 ? Math.min(error.retryAfter * 1000, RETRY_MAX_MS) : backoff
              setSendStatus(conn.id, chatKey, { state: 'retrying', error: failMessage(error) })
              const retry = Promise.withResolvers()
              const timer = setTimeout(() => { void drain(conn, chatKey) }, asked)
              timer.unref?.()
              queue.retry = { timer, resolve: retry.resolve }
              trackOutbound(retry.promise)
              return
            }
            // A failed job keeps its delivery callback: Try again resumes the same
            // message and card instead of dropping it or creating a second card.
            queue.jobs.shift()
            retainFailed(conn.id, chatKey, job, `Send failed after ${job.attempts} attempts: ${failMessage(error)}`)
            rt.warn('ds-bot: im send to %s failed after %d attempts: %s', chatKey, job.attempts, failMessage(error))
            continue
          }
          queue.jobs.shift()
          if (how === 'permanent') {
            retainFailed(conn.id, chatKey, job, failMessage(error))
            rt.warn('ds-bot: im send to %s failed: %s', chatKey, failMessage(error))
          } else {
            await Promise.resolve(job.onDrop?.()).catch(() => {})
            clearSettledSendStatus(conn.id, chatKey, runner, undefined)
          }
          continue
        }
        queue.sending = false
        queue.jobs.shift()
        // Failing to remember the message must not look like a failed send: it
        // would be retried and the chat would get the message twice.
        if (remembersSent) {
          await rememberSent(conn.id, chatKey, job.text, sent).catch(error => rt.warn('ds-bot: im sent message not remembered: %s', error))
        }
        const settled = queue.stoppedSend
        queue.stoppedSend = undefined
        if (connections()[conn.id] !== undefined) {
          await Promise.resolve(job.after?.(sent)).catch(error => rt.warn('ds-bot: im card delivery not remembered: %s', error))
        }
        clearSettledSendStatus(conn.id, chatKey, runner, settled)
        clearPendingSend(conn.id, chatKey, settled)
        if (runner.stopped || runners.get(conn.id) !== runner) break
      }
    } finally {
      queue.sending = false
      queue.draining = false
    }
  }
  const drain = (conn, chatKey) => trackOutbound(drainQueue(conn, chatKey))
  // Per-chat staging chain: keeps async local-image resolution ordered ahead of
  // subsequent replies and cards on the same chat without delaying plain-text sends.
  const outboundStages = new Map()
  const afterStage = (conn, chatKey, run) => {
    const stageKey = `${conn.id}:${chatKey}`
    const prev = outboundStages.get(stageKey) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(run)
    outboundStages.set(stageKey, next)
    const cleanup = () => { if (outboundStages.get(stageKey) === next) outboundStages.delete(stageKey) }
    next.then(cleanup, cleanup)
    return trackOutbound(next)
  }
  const enqueueAfterStage = (conn, chatKey, job) => {
    const stageKey = `${conn.id}:${chatKey}`
    if (!outboundStages.has(stageKey)) {
      enqueue(conn, chatKey, job)
      return
    }
    const runner = runners.get(conn.id)
    afterStage(conn, chatKey, () => {
      const liveConn = fresh(conn.id)
      if (stopped || liveConn === undefined || runners.get(conn.id) !== runner || runner?.stopped) {
        void Promise.resolve(job.onDrop?.()).catch(() => {})
        return
      }
      enqueue(liveConn, chatKey, job)
    })
  }
  const sendText = (conn, chat, body, buttons, after) => enqueueAfterStage(conn, chat.key, { chat, text: body, buttons, after })
  const sendTo = (conn, chatKey, chat, body, buttons, after) => enqueueAfterStage(conn, chatKey, { chat, text: body, buttons, after })
  const originStillValid = (connId, chatKey, runner, senderId, binding) => {
    const liveConn = fresh(connId)
    if (stopped || liveConn === undefined || runners.get(connId) !== runner || runner?.stopped) return undefined
    if (senderId !== undefined && !paired(liveConn, senderId)) return undefined
    if (liveConn.chats?.[chatKey] === undefined) return undefined
    if (binding !== undefined && bindingOf(liveConn, chatKey) !== binding) return undefined
    return liveConn
  }
  const sendReply = (origin, body, { sessionId, botId, prefix = '' } = {}) => {
    const { conn, chatKey, chat, senderId, binding } = origin
    const where = { key: chatKey, kind: chat.kind, title: chat.title }
    const stageKey = `${conn.id}:${chatKey}`
    const runner = runners.get(conn.id)
    const imageLinks = extractLocalMarkdownImages(body)
    const filesPossible = typeof runner?.handle?.sendFile === 'function' || runner?.handle === undefined
    const fileLinks = filesPossible ? extractLocalMarkdownFiles(body) : []
    const maybeImages = typeof rt.mobileEndpoint === 'function'
      && (typeof runner?.handle?.sendImage === 'function' || runner?.handle === undefined)
      && imageLinks.length > 0
    const maybeFiles = filesPossible && fileLinks.length > 0
    if (!maybeImages && !maybeFiles && !outboundStages.has(stageKey)) {
      enqueue(conn, chatKey, { chat: where, text: `${prefix}${body}` })
      return
    }
    afterStage(conn, chatKey, async () => {
      const before = originStillValid(conn.id, chatKey, runner, senderId, binding)
      if (before === undefined) return
      const canImages = maybeImages && typeof runner?.handle?.sendImage === 'function'
      const canFiles = maybeFiles && typeof runner?.handle?.sendFile === 'function'
      if (!canImages && !canFiles) {
        enqueue(before, chatKey, { chat: where, text: `${prefix}${body}` })
        return
      }
      const prepared = await prepareOutboundReply(body, {
        maxBytes: adapters[conn.platform]?.imageMaxBytes,
        resolveImage: canImages ? (path) => rt.mobileEndpoint('markdown-image', {
          sessionId,
          path,
        }, { allowAgentArtifacts: true, trustedAuthorId: botId }) : undefined,
        maxFileBytes: adapters[conn.platform]?.fileMaxBytes,
        resolveFile: canFiles ? (path) => resolveOutboundFile(rt, {
          sessionId,
          path,
          trustedAuthorId: botId,
          maxBytes: adapters[conn.platform]?.fileMaxBytes,
        }) : undefined,
      })
      for (const failure of prepared.failed) {
        rt.warn('ds-bot: im outbound %s %s skipped: %s', failure.kind ?? 'image', failure.path, failure.reason)
      }
      const liveConn = originStillValid(conn.id, chatKey, runner, senderId, binding)
      if (liveConn === undefined) return
      const mediaCount = prepared.images.length + prepared.files.length
      const fullText = prepared.text !== '' ? `${prefix}${prepared.text}` : (mediaCount > 0 && prefix !== '' ? prefix.trimEnd() : '')
      if (fullText !== '') enqueue(liveConn, chatKey, { chat: where, text: fullText })
      for (const image of prepared.images) enqueue(liveConn, chatKey, { chat: where, image })
      for (const file of prepared.files) enqueue(liveConn, chatKey, { chat: where, file })
    })
  }

  // ----------------------------------------------------------------- inbound
  const requested = (conn, msg) => {
    if ((conn.requests ?? []).some(entry => entry.id === msg.sender.id)) return false
    conn.requests = [...(conn.requests ?? []), {
      id: msg.sender.id, name: msg.sender.name, chatKey: msg.chat.key, chatKind: msg.chat.kind,
      ...(msg.chat.kind === 'group' ? { chatTitle: msg.chat.title } : {}),
      at: Date.now(),
    }]
    return true
  }

  const targetName = (conn, target) => {
    if (target?.botId !== undefined) return rt.botOf(target.botId)?.name
    if (target?.roomId !== undefined) return rt.roomOf(target.roomId)?.name
    return undefined
  }
  const resolveTarget = (conn, chat) => {
    // A chat record can be absent entirely (removed while an action was in
    // flight): the lookup must read `undefined` cleanly instead of throwing a
    // TypeError that poisons the caller's retry loop.
    if (chat === undefined || chat === null) return undefined
    const target = chat.target ?? (chat.kind === 'direct' ? { botId: conn.botId } : undefined)
    if (target?.botId !== undefined && rt.botOf(target.botId) !== undefined) return target
    if (target?.roomId !== undefined && rt.roomOf(target.roomId) !== undefined) return target
    return undefined
  }

  const rememberWeixinRequest = async (conn, requestId, chatKey, senderId, attribution) => {
    // DSH can restore its queued prompt after a restart. Commit the route
    // before handing it the request so the two cannot be saved in the wrong order.
    const entry = { chatKey, senderId, binding: bindingOf(conn, chatKey), pairedAt: conn.paired?.find(peer => peer.id === senderId)?.at }
    const recent = conn.weixinRequests = { ...conn.weixinRequests, [requestId]: entry }
    const ids = Object.keys(recent)
    for (let i = 0; i < ids.length - WEIXIN_REQUESTS_KEEP; i++) delete recent[ids[i]]
    try {
      await rt.save({ required: true })
      rememberRequestChannel(requestId, conn, attribution)
    } catch (error) {
      delete conn.weixinRequests[requestId]
      throw error
    }
  }

  const weixinRequestOf = (source, sessionId) => {
    const rpcId = source?.rpcId
    if (typeof rpcId !== 'string' || !rpcId.startsWith('im:weixin:') || source.kind !== 'user' || source.principal !== undefined) return undefined
    for (const conn of Object.values(connections())) {
      if (conn.platform !== 'weixin' || conn.enabled === false) continue
      const entry = rt.own(conn.weixinRequests, rpcId)
      if (entry?.binding === undefined || bindingOf(conn, entry.chatKey) !== entry.binding) continue
      if (!conn.paired?.some(peer => peer.id === entry.senderId && peer.at === entry.pairedAt)) continue
      const target = resolveTarget(conn, conn.chats[entry.chatKey])
      if (target === undefined) continue
      const targetSession = target.botId !== undefined ? chatOfBot(target.botId) : rt.sessionOfRoom(rt.roomOf(target.roomId))
      if (targetSession === sessionId && (entry.consumedOn === undefined || entry.consumedOn === sessionId)) return { conn, entry }
    }
    return undefined
  }

  // Privacy and local-only approvals (e.g. Full-access directLocal cards, plugin_manager,
  // schedule_script, browser writes, durable folder grants) must stay on the user's computer
  // or phone: never expose answerable IM controls and never allow IM answers.
  const isPrivacyApprovalId = id => typeof id === 'string' && id !== '' && rt.isPrivacyApproval?.(id) === true
  const isPrivacyApprovalEntry = entry => entry?.privacy === true || isPrivacyApprovalId(entry?.id)
  const isLocalOnlyApprovalId = id => typeof id === 'string' && id !== '' && (isPrivacyApprovalId(id) || rt.isLocalOnlyApproval?.(id) === true)
  const isLocalOnlyApprovalEntry = entry => isPrivacyApprovalEntry(entry) || isLocalOnlyApprovalId(entry?.id)
  const refusedApprovalText = id => text(isPrivacyApprovalId(id) ? 'privacyApprovalRefused' : 'localApprovalRefused')

  // One card this chat was sent and has not answered yet. A button names its own
  // card, so it must never fall through to a newer card of the same kind.
  const openCard = (conn, chatKey, cardKey) => {
    if (cardKey.startsWith('a:') && isLocalOnlyApprovalId(cardKey.slice(2))) return undefined
    const binding = bindingOf(conn, chatKey)
    if (binding === undefined) return undefined
    const entries = runtimes.get(conn.id)?.data?.cards[cardKey]
    const entry = entries?.find(item => item.chatKey === chatKey && item.answer === undefined
      && (item.binding ?? legacyCardBinding(cardKey)) === binding)
    return entry === undefined ? undefined : { cardKey, entry }
  }
  const questionById = (id) => {
    for (const [sessionId, question] of Object.entries(state.questions ?? {})) {
      if (question.id === id) return { sessionId, question }
    }
    return undefined
  }
  const viewById = id => {
    for (const [sessionId, view] of Object.entries(state.views ?? {})) {
      if (view.id === id) return { sessionId, view }
    }
    return undefined
  }
  const legacyCardBinding = cardKey => {
    const id = cardKey.slice(2)
    const found = cardKey.startsWith('q:') ? questionById(id)
      : cardKey.startsWith('v:') ? viewById(id)
        : rt.approvalsView?.().find(entry => entry.id === id)
    const card = found?.question ?? found?.view ?? found
    const sessionId = found?.sessionId
    if (card === undefined || card.imOrigin !== undefined || card.roomId !== undefined || rt.groupOwners.has(sessionId)) return undefined
    const botId = rt.chatOwners.get(sessionId) ?? rt.pastOwners.get(sessionId)?.botId
    return botId === undefined ? undefined : `bot:${botId}`
  }
  // A button action carries the platform's own id (telegram's callback_query
  // id): the card-answer request derived from it is deterministic, so a
  // redelivered action after a crash answers the card through the same
  // idempotency receipt instead of appending the answer a second time.
  const cardAnswerRequestId = (conn, actionId, accountPin) => {
    const accountId = accountPin !== undefined ? accountPin : conn.account?.id
    return typeof actionId === 'string' && actionId.trim() !== ''
      ? `im:${conn.platform}:${conn.id}:action:${accountId ?? ''}:${actionId.trim()}`
      : `im:${conn.platform}:${randomUUID()}`
  }
  // The account segment of a dedupe key. A runner pins its account at start so
  // that even if `conn.account` is ever mutated underneath it, keys the old
  // runner derives can never slip into the new account's epoch. The pin follows
  // the account the runner's own adapter last reported, since that is the
  // account its credentials actually poll.
  const accountKeyOf = (conn, accountPin) => {
    const id = accountPin !== undefined && accountPin !== null ? accountPin : conn.account?.id
    return id !== undefined && id !== null ? String(id) : ''
  }
  // Backward compatibility for connections that never switched accounts since
  // the epoch-qualified keys were introduced (epoch 0 — including every
  // connection upgraded from a build that wrote unqualified keys): their
  // pre-upgrade dedupe evidence and idempotency receipts carry no account
  // segment at all, so a redelivery of a pre-upgrade message must be matched
  // against BOTH the qualified and the legacy unqualified form. Once the
  // account is actually replaced (epoch >= 1) only the qualified form is
  // consulted, so the new account can never collide with the old one's ids.
  const hasLegacyKeyCompat = conn => conn.accountEpoch === undefined || conn.accountEpoch === 0

  // Same proof-validity rule the inbound message path uses, hoisted so the
  // card-answer durability check shares it exactly.
  const isDurableImProofValid = (sid, reqId, userMessage = false) => {
    if (typeof rt.isDurableProofStillValid === 'function') {
      return rt.isDurableProofStillValid(sid, reqId, userMessage)
    }
    if (userMessage === true) return true
    return typeof sid === 'string' && sid !== '' && rt.isSupersededPart?.(sid) !== true
  }

  // A card answer riding on a deterministic action receipt must never be
  // appended twice and never be acked before it is durable. The receipt scan
  // is scoped to the session the card lives on, so an unrelated Bot's corrupt
  // archive can never throw here. Returns 'confirmed' when the exact answer
  // is already durably recorded, 'unconfirmed' when it reached DSH but its
  // flush cannot be proven yet, and 'absent' when nothing of it exists.
  // Retryable rejection of a card action whose answer reached the session but
  // cannot be proven durable: the adapter holds its cursor and redelivers, and
  // the deterministic receipt check then confirms instead of re-answering.
  const undurableActionError = () => Object.assign(
    new Error('the card answer was admitted but is not durably confirmed yet'),
    { durable: false },
  )
  const assertDurableProof = (proof) => {
    if (proof === undefined) return
    if (!isDurableImProofValid(proof.sessionId, proof.requestId, proof.userMessage === true)) {
      throw undurableActionError()
    }
  }
  const confirmActionAdmission = async (sessionId, requestId) => {
    if (typeof rt.findAdmittedForSend !== 'function') return { status: 'absent' }
    const admitted = await rt.findAdmittedForSend({
      ref: sessionId,
      refs: [sessionId],
      requestId,
      callerSupplied: true,
      targetOnly: true,
    })
    if (admitted?.admitted !== true) return { status: 'absent' }
    let userMessage = admitted.userMessage === true
    let confirmed = admitted.durable === true
      && isDurableImProofValid(admitted.sessionId, requestId, userMessage)
    if (!confirmed && admitted.sessionId !== undefined) {
      const flushed = await rt.confirmSessionFlushed?.(admitted.sessionId, requestId) === true
      userMessage = false
      confirmed = flushed && isDurableImProofValid(admitted.sessionId, requestId, false)
    }
    if (!confirmed) return { status: 'unconfirmed' }
    return { status: 'confirmed', proof: { sessionId: admitted.sessionId, requestId, userMessage } }
  }

  // A deterministic action whose card is no longer answerable — the question or
  // view already left the state, the runtime entry was settled or pruned, or
  // the button index no longer exists — must NEVER be dismissed as a no-op
  // before its own receipt was interrogated: the card can be gone precisely
  // BECAUSE this action's answer landed, and when that answer's session flush
  // silently failed, treating the redelivery as consumed would ack the cursor
  // past an answer nothing durably holds. The receipt lookup first tries the
  // route record of the original attempt (kept across retries for exactly this
  // purpose), then scans the sessions this chat can currently or formerly have
  // pointed at, so a redelivery after a restart — with every in-memory record
  // gone — is judged by the same evidence. 'confirmed' means the answer is
  // durably recorded and the redelivery is a genuine no-op; 'unconfirmed'
  // throws retryably so the adapter holds its cursor; 'absent' means the
  // action truly never reached anything and the card is just stale.
  const confirmStaleActionReceipt = async (conn, chat, actionId, accountPin) => {
    if (typeof actionId !== 'string' || actionId.trim() === '' || typeof rt.findAdmittedForSend !== 'function') return { status: 'absent' }
    const requestId = cardAnswerRequestId(conn, actionId, accountPin)
    const known = requests.get(requestId)
    if (known?.sessionId !== undefined) return confirmActionAdmission(known.sessionId, requestId)
    // The route record is the in-memory fast path; it is consulted BEFORE
    // anything touches the chat record, so a redelivery whose chat has since
    // been removed is still confirmed through it. Beyond that point a missing
    // chat (removed from the connection, or never recorded) must never throw
    // a TypeError — the scan simply works with what survives: a direct chat
    // still falls back to the connection's default Bot, a group without its
    // record has no target at all and reads 'absent'.
    if (chat === undefined || chat === null) return { status: 'absent' }
    const stored = conn.chats?.[chat.key]
    const target = resolveTarget(conn, stored ?? (chat.kind === 'direct' ? { kind: 'direct' } : undefined))
    const targetRef = target?.botId ?? target?.roomId
    const refs = [
      targetRef,
      ...(Array.isArray(stored?.pastTargets) ? stored.pastTargets : []),
      // Chats removed from the connection leave their routing history behind
      // exactly for this scan: the answer being confirmed was admitted while
      // the record still existed, so its session is only findable through the
      // targets recorded at removal. This is what keeps a deleted group chat's
      // redelivery retryable instead of falsely reading 'absent'. The scope is
      // strictly this chat's own removals — same key AND same kind: another
      // chat's removal records never enter the scan, so one corrupt archive
      // left behind by a different chat can never poison this one.
      ...(Array.isArray(conn.removedChatTargets)
        ? conn.removedChatTargets
          .filter(item => item?.kind === (stored?.kind ?? chat.kind) && item?.chatKey === chat.key)
          .map(item => item.target)
        : []),
      // The connection's default-Bot history belongs to DIRECT chats only:
      // a group never pointed at those bots, so dragging their archives into
      // a group callback's scan scope lets one corrupt unrelated DM archive
      // throw into — and poison — the group's receipt verdict.
      ...((stored?.kind ?? chat.kind) === 'direct' && Array.isArray(conn.pastBotIds) ? conn.pastBotIds : []),
    ].filter(ref => ref !== undefined)
    if (refs.length === 0) return { status: 'absent' }
    const admitted = await rt.findAdmittedForSend({
      ref: targetRef,
      refs,
      requestId,
      callerSupplied: true,
      targetOnly: true,
      includeMemberSegments: true,
    })
    if (admitted?.admitted !== true) return { status: 'absent' }
    let userMessage = admitted.userMessage === true
    let confirmed = admitted.durable === true
      && isDurableImProofValid(admitted.sessionId, requestId, userMessage)
    if (!confirmed && admitted.sessionId !== undefined) {
      const flushed = await rt.confirmSessionFlushed?.(admitted.sessionId, requestId) === true
      userMessage = false
      confirmed = flushed && isDurableImProofValid(admitted.sessionId, requestId, false)
    }
    if (!confirmed) return { status: 'unconfirmed' }
    return { status: 'confirmed', proof: { sessionId: admitted.sessionId, requestId, userMessage } }
  }
  // The verdict for a card action that cannot be answered because its card is
  // gone or unanswerable: 'answered' when the action's own receipt proves the
  // answer is durably consumed (nothing more to do, no stale text), undefined
  // when it is genuinely unknown and the caller falls back to the stale reply.
  // An unconfirmed receipt throws retryably — the cursor must not advance past
  // an answer that is not yet durable.
  const consumedCardAction = async (conn, chat, cardKey, actionId, accountPin, proofRef) => {
    const verdict = await confirmStaleActionReceipt(conn, chat, actionId, accountPin)
    if (verdict.status === 'unconfirmed') throw undurableActionError()
    if (verdict.status !== 'confirmed') return undefined
    if (cardKey !== undefined) {
      await settleCard(conn.id, cardKey, text('answered'))
      await settledEdits(conn)
    }
    assertDurableProof(verdict.proof)
    if (proofRef !== undefined) proofRef.proof = verdict.proof
    return 'answered'
  }

  const answerViewCard = async (conn, chat, cardKey, index, senderId, actionId, accountPin, proofRef) => {
    if (openCard(conn, chat.key, cardKey) === undefined) return false
    const found = viewById(cardKey.slice(2))
    if (found === undefined) {
      // The view left the state — possibly BECAUSE this action's answer
      // landed. Before declaring the card stale, its deterministic receipt
      // decides: only a durably confirmed answer may no-op, an unconfirmed
      // one must hold the cursor, and only a truly absent receipt is stale.
      const consumed = await consumedCardAction(conn, chat, cardKey, actionId, accountPin, proofRef)
      if (consumed === 'answered') return 'answered'
      await sendCardReply(conn, chat, text('stale'))
      return 'stale'
    }
    const choice = imViewChoices(found.view.view)[index]
    if (choice === undefined || found.view.issueDraft !== undefined) return false
    return submitViewCard(conn, chat, cardKey, found, choice, senderId, actionId, accountPin, proofRef)
  }
  const submitViewCard = async (conn, chat, cardKey, found, choice, senderId, actionId, accountPin, proofRef) => {
    if (openCard(conn, chat.key, cardKey) === undefined || found.view.issueDraft !== undefined) return false
    if (!canAnswerCard(found.sessionId, found.view, conn, chat)) return false
    const deterministic = typeof actionId === 'string' && actionId.trim() !== ''
    const requestId = cardAnswerRequestId(conn, actionId, accountPin)
    if (deterministic) {
      // Before re-invoking the answer, check whether THIS exact action's
      // receipt already reached the session: a redelivery after a flush error
      // or a crash confirms the flush instead of appending the answer again.
      const prior = await confirmActionAdmission(found.sessionId, requestId)
      if (prior.status === 'confirmed') {
        await settleCard(conn.id, cardKey, choice.label)
        await settledEdits(conn)
        assertDurableProof(prior.proof)
        if (proofRef !== undefined) proofRef.proof = prior.proof
        return 'answered'
      }
      if (prior.status === 'unconfirmed') throw undurableActionError()
    }
    rememberRequest(requestId, conn, chat.key, senderId, { roomCardOrigin: found.view.imOrigin, sessionId: found.sessionId })
    let confirmedProof
    try {
      await rt.answerView(found.sessionId, found.view.id, choice.action, choice.values, requestId)
      if (deterministic) {
        // A session flush that failed silently (resolved false instead of
        // throwing) must not be acked: the action stays unconsumed and the
        // redelivery confirms through the receipt instead.
        const verdict = await confirmActionAdmission(found.sessionId, requestId)
        if (verdict.status !== 'confirmed') throw undurableActionError()
        confirmedProof = verdict.proof
      }
      await settleCard(conn.id, cardKey, choice.label)
      await settledEdits(conn)
      assertDurableProof(confirmedProof)
      if (proofRef !== undefined && confirmedProof !== undefined) proofRef.proof = confirmedProof
    } catch (error) {
      if (error?.durable !== false) requests.delete(requestId)
      if (error?.code === 'bot/stale') {
        await settleCard(conn.id, cardKey, text('answered'))
        await sendCardReply(conn, chat, text('stale'))
        await settledEdits(conn)
        return 'stale'
      }
      throw error
    }
    return 'answered'
  }
  const answerViewCode = async (conn, chat, body, senderId, actionId, accountPin, proofRef) => {
    if (!/^[!/]card\b/i.test(body)) {
      const legacy = /^(V([1-9]\d*))(?=\s|$)/i.exec(body)
      if (legacy === null || !isLegacyImViewFormAnswer(body.slice(legacy[0].length))) return false
      const data = await dataOf(conn.id)
      if (Number(legacy[2]) > data.legacyViewCodeCutoff) return false
      await sendCardReply(conn, chat, `Card replies now start with !card — use !card ${legacy[1].toUpperCase()} … on the refreshed card.`)
      return true
    }
    const command = /^(?:!card|\/card(?:@\S+)?)\s+(V[1-9]\d*)(?=\s|$)/i.exec(body)
    if (command === null) {
      await sendCardReply(conn, chat, 'Invalid card reply. Use !card <code> followed by your answer.')
      return true
    }
    const code = command[1].toUpperCase()
    const answer = body.slice(command[0].length).replace(/^[ \t]+/, '')
    const data = runtimes.get(conn.id)?.data
    const binding = bindingOf(conn, chat.key)
    const held = data === undefined ? undefined : Object.entries(data.cards).find(([key, entries]) => key.startsWith('v:') && entries.some(entry => entry.code === code && entry.chatKey === chat.key))
    // Every "no longer answerable" / "stale" branch below is exactly where a
    // redelivered form reply lands when its own first attempt already answered
    // the card: the card is gone or settled PRECISELY because that answer
    // landed. Before any of them may consume the message (and mark it seen),
    // the deterministic typed-action receipt decides — confirmed means the
    // answer is durable and the dismissal is safe, unconfirmed throws
    // retryably so the cursor never advances past it, and only a truly absent
    // receipt is genuinely stale.
    if (held === undefined) {
      const consumed = await consumedCardAction(conn, chat, undefined, actionId, accountPin, proofRef)
      if (consumed !== 'answered') await sendCardReply(conn, chat, 'This card is no longer answerable in this chat.')
      return true
    }
    const delivery = held[1].find(entry => entry.code === code && entry.chatKey === chat.key)
    if (binding === undefined || delivery.binding !== binding) {
      const consumed = await consumedCardAction(conn, chat, undefined, actionId, accountPin, proofRef)
      if (consumed !== 'answered') await sendCardReply(conn, chat, 'This card is no longer answerable in this chat.')
      return true
    }
    const found = viewById(held[0].slice(2))
    if (found === undefined || openCard(conn, chat.key, held[0]) === undefined
      || found.view.issueDraft !== undefined || !canAnswerCard(found.sessionId, found.view, conn, chat)) {
      const consumed = await consumedCardAction(conn, chat, held[0], actionId, accountPin, proofRef)
      if (consumed !== 'answered') await sendCardReply(conn, chat, text('stale'))
      return true
    }
    const parsed = parseImViewForm(found.view.view, answer)
    if (parsed.error !== undefined) {
      await sendCardReply(conn, chat, `Invalid view answer: ${parsed.error.slice(0, 180)}`)
      return true
    }
    try {
      const answered = await submitViewCard(conn, chat, held[0], found, parsed, senderId, actionId, accountPin, proofRef)
      if (answered === false) {
        const consumed = await consumedCardAction(conn, chat, held[0], actionId, accountPin, proofRef)
        if (consumed !== 'answered') await sendCardReply(conn, chat, text('stale'))
      }
    } catch (error) {
      if (error?.code !== 'bot/invalid') throw error
      await sendCardReply(conn, chat, `Invalid view answer: ${String(error.message).slice(0, 180)}`)
    }
    return true
  }
  // 'answered': the answer continued the turn the chat claimed. 'stale': the card was
  // gone and only the stale text was sent, so this chat claims nothing. false: the pick
  // was not an answer to this card at all.
  const answerQuestionCard = async (conn, chat, cardKey, labels, senderId, actionId, accountPin, proofRef) => {
    const held = openCard(conn, chat.key, cardKey)
    if (held === undefined) return false
    const found = questionById(held.cardKey.slice(2))
    if (found === undefined) {
      // The question already left the state. For a redelivered button action
      // this can mean its own answer landed but the runtime file lost the
      // settlement: confirm through the deterministic receipt instead of
      // dropping the action or re-answering blindly. An admitted answer whose
      // durability was never proven throws retryably — the cursor must never
      // advance past it — and only a receipt that is truly absent reads
      // 'stale'.
      const consumed = await consumedCardAction(conn, chat, held.cardKey, actionId, accountPin, proofRef)
      if (consumed === 'answered') return 'answered'
      await sendCardReply(conn, chat, text('stale'))
      return 'stale'
    }
    const valid = labels.filter(label => (found.question.options ?? []).some(option => option.label === label))
    if (valid.length === 0) return false
    if (!canAnswerCard(found.sessionId, found.question, conn, chat)) return false
    const deterministic = typeof actionId === 'string' && actionId.trim() !== ''
    const requestId = cardAnswerRequestId(conn, actionId, accountPin)
    if (deterministic) {
      const prior = await confirmActionAdmission(found.sessionId, requestId)
      if (prior.status === 'confirmed') {
        await settleCard(conn.id, held.cardKey, valid.join(', '))
        await settledEdits(conn)
        assertDurableProof(prior.proof)
        if (proofRef !== undefined) proofRef.proof = prior.proof
        return 'answered'
      }
      if (prior.status === 'unconfirmed') throw undurableActionError()
    }
    rememberRequest(requestId, conn, chat.key, senderId, { roomCardOrigin: found.question.imOrigin, sessionId: found.sessionId })
    let confirmedProof
    try {
      await rt.answerQuestion(found.sessionId, found.question.id, { selected: valid }, requestId)
      if (deterministic) {
        const verdict = await confirmActionAdmission(found.sessionId, requestId)
        if (verdict.status !== 'confirmed') throw undurableActionError()
        confirmedProof = verdict.proof
      }
      await settleCard(conn.id, held.cardKey, valid.join(', '))
      await settledEdits(conn)
      assertDurableProof(confirmedProof)
      if (proofRef !== undefined && confirmedProof !== undefined) proofRef.proof = confirmedProof
    } catch (error) {
      if (error?.durable !== false) requests.delete(requestId)
      if (error?.code === 'bot/stale') {
        await settleCard(conn.id, held.cardKey, text('answered'))
        await sendCardReply(conn, chat, text('stale'))
        await settledEdits(conn)
        return 'stale'
      }
      throw error
    }
    return 'answered'
  }
  const answerApprovalCard = async (conn, chat, cardKey, choice) => {
    const id = cardKey.slice(2)
    if (isLocalOnlyApprovalId(id)) {
      await sendCardReply(conn, chat, refusedApprovalText(id))
      return 'refused'
    }
    const held = openCard(conn, chat.key, cardKey)
    if (held === undefined) return false
    try {
      rt.answerApproval(held.cardKey.slice(2), choice, { channel: 'im' })
      await settleCard(conn.id, held.cardKey, choice === 'allow' ? text('allow') : text('reject'))
      await settledEdits(conn)
    } catch (error) {
      if (error?.code === 'bot/refused') {
        await sendCardReply(conn, chat, refusedApprovalText(id))
        return 'refused'
      }
      if (error?.code === 'bot/stale') {
        await sendCardReply(conn, chat, text('stale'))
        return 'stale'
      }
      throw error
    }
    return 'answered'
  }
  const sendCardReply = async (conn, chat, body) => sendText(conn, { key: chat.key, kind: chat.kind, title: chat.title }, body)

  // The chat's newest still-open card, questions and approvals together: a bare
  // number answers whatever arrived last, not always a question.
  const newestOpenCard = (conn, chatKey) => {
    const data = runtimes.get(conn.id)?.data
    if (data === undefined) return undefined
    for (const cardKey of Object.keys(data.cards).reverse()) {
      if (!cardKey.startsWith('q:') && !cardKey.startsWith('a:') && !cardKey.startsWith('v:')) continue
      if (cardKey.startsWith('a:') && isLocalOnlyApprovalId(cardKey.slice(2))) continue
      const entry = openCard(conn, chatKey, cardKey)?.entry
      if (entry === undefined) continue
      if (entry.numbered ?? !cardKey.startsWith('v:')) return { cardKey, entry }
    }
    return undefined
  }
  const openLocalOnlyCardKind = (conn, chatKey) => {
    const binding = bindingOf(conn, chatKey)
    const data = runtimes.get(conn.id)?.data
    if (binding === undefined || data === undefined) return null
    let foundLocal = false
    for (const [cardKey, entries] of Object.entries(data.cards)) {
      if (!cardKey.startsWith('p:') && !cardKey.startsWith('a:')) continue
      const id = cardKey.slice(2)
      const isPrivacy = isPrivacyApprovalId(id)
      const isLocalOnly = isPrivacy || isLocalOnlyApprovalId(id)
      if (!isLocalOnly) continue
      if (entries?.some(item => item.chatKey === chatKey && item.answer === undefined
        && (item.binding ?? legacyCardBinding(cardKey)) === binding)) {
        if (isPrivacy) return 'privacy'
        foundLocal = true
      }
    }
    return foundLocal ? 'local' : null
  }

  // In-flight inbound deliveries by key, separate from the durably-seen store:
  // a redelivery that arrives while the first attempt is still being processed
  // must await that attempt and inherit its failure instead of being treated as
  // either a fresh message or a confirmed one.
  const inboundInFlight = new Map()
  // Session log corruption can never heal by redelivering the same message:
  // mark it permanent so a polling adapter acks the poisoned update instead of
  // re-reading it forever and blocking every message behind it.
  // Only corruption of the TARGET session itself — the decorated error carries
  // the quarantined session's record — can never heal by redelivering, so only
  // that is permanent. A bare corrupt error thrown while the admission scan
  // read an unrelated archive must NOT poison this chat's delivery: the scan
  // error never even says which archive failed, so it stays retryable and the
  // redelivery simply re-scans.
  const markUnretryable = (error) => {
    if (error?.corruptSession !== undefined || error?.cause?.corruptSession !== undefined) {
      error.permanent = true
    }
    throw error
  }

  // Every platform-redelivered message enters through this funnel: dedupe by the
  // key the adapter derives from the platform's own message id, share one
  // in-flight attempt, and only the surviving delivery is processed.
  const onMessage = (conn, accountPin) => (msg) => {
    const platformMsgId = msg.messageId !== undefined && String(msg.messageId).trim() !== '' ? String(msg.messageId).trim() : ''
    // The dedupe key carries the account behind the connection: a swapped-in
    // account reuses the same chat keys and overlapping platform message ids,
    // and its messages must never be mistaken for the old account's
    // redeliveries.
    const accountKey = accountKeyOf(conn, accountPin)
    const inboundKey = platformMsgId !== '' ? `${conn.id}:${accountKey}:${msg.chat.key}:${platformMsgId}` : ''
    const legacyKey = platformMsgId !== '' && hasLegacyKeyCompat(conn) ? `${conn.id}:${msg.chat.key}:${platformMsgId}` : ''
    // Deduplicate platform redeliveries BEFORE card-answer or command handlers so a
    // redelivered ordinary message (e.g. "1") can never answer a newly opened card (#2077).
    if (inboundKey !== '') {
      if (Array.isArray(conn.seenInbound)
        && (conn.seenInbound.includes(inboundKey) || (legacyKey !== '' && conn.seenInbound.includes(legacyKey)))) return Promise.resolve()
      const inFlight = inboundInFlight.get(inboundKey)
      if (inFlight !== undefined) {
        // The first attempt is still deciding this message's fate; the redelivery
        // must never race ahead of it — it succeeds or fails exactly with it.
        return inFlight
      }
      // A redelivery is already proven when either the qualified or the legacy
      // unqualified form of its key is in memory; only the qualified form is
      // marked, since nothing post-upgrade ever derives the legacy form for a
      // fresh mark.
      if (seenInboundIds.has(inboundKey) || (legacyKey !== '' && seenInboundIds.has(legacyKey))) return Promise.resolve()
      markInboundSeen(inboundKey)
    }
    const delivery = (async () => processInbound(conn, msg, inboundKey, legacyKey, accountPin))()
    if (inboundKey !== '') {
      inboundInFlight.set(inboundKey, delivery)
      const cleanup = () => { if (inboundInFlight.get(inboundKey) === delivery) inboundInFlight.delete(inboundKey) }
      delivery.then(cleanup, cleanup)
    }
    return delivery
  }

  // ANY failure anywhere in the inbound pipeline — including the first
  // chat-recording save before the inner try/catch even starts — must release
  // the in-memory dedupe key, or a redelivery is mistaken for a confirmed
  // duplicate and dropped without ever reaching DSH.
  const processInbound = async (conn, msg, inboundKey, legacyKey = '', accountPin) => {
    try {
      return await processInboundInner(conn, msg, inboundKey, legacyKey, accountPin)
    } catch (error) {
      if (inboundKey !== '') seenInboundIds.delete(inboundKey)
      throw error
    }
  }
  const processInboundInner = async (conn, msg, inboundKey, legacyKey = '', accountPin) => {
    if (!paired(conn, msg.sender.id)) {
      if (msg.chat.kind === 'group' && !msg.mentioned) return
      if (!requested(conn, msg)) return
      await rt.save()
      await sendText(conn, msg.chat, text('requested'))
      return
    }
    conn.chats ??= {}
    if (msg.chat.kind === 'group' && !msg.mentioned) return
    if (conn.chats[msg.chat.key] === undefined) {
      conn.chats[msg.chat.key] = { kind: msg.chat.kind, title: msg.chat.title, at: Date.now() }
      await rt.save()
    } else if (typeof msg.chat.title === 'string' && msg.chat.title !== '' && conn.chats[msg.chat.key].title !== msg.chat.title) {
      // A group rename (or a first title after the chat was recorded by an older
      // build): keep the stored name fresh so the settings page shows the real one.
      conn.chats[msg.chat.key].title = msg.chat.title
      await rt.save()
    }
    const raw = String(msg.text ?? '')
    const body = raw.trim()
    const chat = conn.chats[msg.chat.key]
    const target = resolveTarget(conn, chat)
    // A plain-text card answer — a typed numeric pick or a `!card` form reply
    // — has no callback-query id of its own, but it still needs the same
    // deterministic receipt contract a button action gets, or a redelivery
    // after a flush failure cannot find its own admission and a `durable:
    // false` failure cannot retry cleanly. The platform message id behind the
    // inbound dedupe key is the only stable evidence the redelivery repeats,
    // so the derived action id rides on it (and on the account pin, exactly
    // like callback actions do).
    const typedActionId = inboundKey !== '' ? `inbound:${inboundKey}` : undefined
    const persistInboundSeen = async () => {
      if (inboundKey === '') return
      const seen = Array.isArray(conn.seenInbound) ? conn.seenInbound : (conn.seenInbound = [])
      if (!seen.includes(inboundKey)) {
        seen.push(inboundKey)
        while (seen.length > 200) seen.shift()
        await rt.save().catch(() => {})
      }
    }
    const releaseInboundSeen = () => {
      if (inboundKey !== '') seenInboundIds.delete(inboundKey)
    }
    const checkPriorImAdmission = async () => {
      if (inboundKey === '' || typeof rt.findAdmittedForSend !== 'function') return false
      const targetRef = target?.botId ?? target?.roomId
      // The receipt scan is scoped to this chat's current target AND its
      // recorded former bindings (`chat.pastTargets` and connection-level
      // `conn.pastBotIds` for direct chats): a redelivery can only have been
      // admitted where this chat pointed when it first arrived, so scanning
      // the whole team's cold archives is never needed — and must never
      // happen, because one unrelated Bot's corrupt archive would otherwise
      // throw here and brick THIS chat's healthy delivery. Same-kind removed
      // chats contribute their removal-time targets as well: a chat deleted
      // and re-created loses its own pastTargets, but the redelivery of a
      // message first admitted before the removal can only be found there.
      const relevantRefs = [
        targetRef,
        ...(Array.isArray(chat?.pastTargets) ? chat.pastTargets : []),
        // Same-kind removed chats contribute their removal-time targets as
        // well: a chat deleted and re-created loses its own pastTargets, but
        // the redelivery of a message first admitted before the removal can
        // only be found there. The scope is strictly THIS chat's removal
        // records — same key AND same kind: one corrupt archive a different
        // removed chat pointed at can never throw into this chat's delivery
        // and brick it.
        ...(Array.isArray(conn.removedChatTargets)
          ? conn.removedChatTargets.filter(item => item?.kind === msg.chat.kind && item?.chatKey === msg.chat.key).map(item => item.target)
          : []),
        ...(msg.chat.kind === 'direct' && Array.isArray(conn.pastBotIds) ? conn.pastBotIds : []),
      ].filter(ref => ref !== undefined)
      // A redelivery is judged across EVERY receipt form it could have been
      // admitted under before any scan error may surface: one corrupt archive
      // hit while scanning the qualified key must never mask a perfectly
      // readable receipt sitting under another key — the redelivery would
      // otherwise retry forever (or worse, once the error turned permanent,
      // be stepped past even though its admission is right there). Every
      // scan error is therefore deferred; only when NO key produced any
      // admission verdict at all does the first error throw.
      let deferredError
      const deferScan = async (scan) => {
        try {
          return await scan()
        } catch (error) {
          if (deferredError === undefined) deferredError = error
          return undefined
        }
      }
      const confirmCandidate = async (priorRequestId) => {
        const admitted = await deferScan(() => rt.findAdmittedForSend({
          ref: targetRef,
          refs: relevantRefs,
          requestId: priorRequestId,
          callerSupplied: true,
          targetOnly: true,
        }))
        if (admitted?.admitted !== true) return false
        let confirmed = admitted.durable === true
          && isDurableImProofValid(admitted.sessionId, priorRequestId, admitted.userMessage === true)
        if (!confirmed && admitted.sessionId !== undefined) {
          const flushed = await rt.confirmSessionFlushed?.(admitted.sessionId, priorRequestId) === true
          confirmed = flushed && isDurableImProofValid(admitted.sessionId, priorRequestId, false)
        }
        // The request already reached DSH, so a retry never risks a duplicate —
        // but until the receiving Session confirms its flush, the admission is
        // not durable. Resolving success here — even a dedupe-success — would
        // let the adapter ack the update past a message a host crash can still
        // lose, so only a CONFIRMED admission may drop the redelivery; an
        // unconfirmed one rejects retryably exactly like the first delivery.
        if (!confirmed) {
          throw Object.assign(
            new Error('the message reached DSH but is not durably confirmed yet'),
            { durable: false },
          )
        }
        await persistInboundSeen()
        return true
      }
      // A bare number or a `!card` form reply does not carry a platform action
      // id, but its first attempt was still admitted under the deterministic
      // typed-action receipt derived from the inbound key. Scanning it here —
      // BEFORE the dispatch paths below and BEFORE the ordinary enqueue — is
      // what keeps a redelivery whose card already left the pending list from
      // falling through into the Bot as a duplicate ordinary message.
      if (typedActionId !== undefined) {
        const verdict = await deferScan(() => confirmStaleActionReceipt(conn, msg.chat, typedActionId, accountPin))
        if (verdict?.status === 'unconfirmed') {
          throw Object.assign(
            new Error('the card answer reached DSH but is not durably confirmed yet'),
            { durable: false },
          )
        }
        if (verdict?.status === 'confirmed') {
          assertDurableProof(verdict.proof)
          await persistInboundSeen()
          return true
        }
      }
      // Epoch-0 compatibility: a message first delivered before the account
      // epoch qualified the keys was receipted under the legacy unqualified
      // request id, so a redelivery of it is only a duplicate when BOTH forms
      // are scanned — the qualified one first, the legacy one for the upgrade
      // path.
      const candidateIds = [`im:${conn.platform}:${inboundKey}`]
      if (legacyKey !== '') candidateIds.push(`im:${conn.platform}:${legacyKey}`)
      for (const priorRequestId of candidateIds) {
        if (await confirmCandidate(priorRequestId)) return true
      }
      if (deferredError !== undefined) throw deferredError
      return false
    }
    try {
      const trimmedStart = raw.trimStart()
      const isReservedCardCommand = /^[!/]card\b/i.test(trimmedStart)
      // Reserved `!card` / `/card` commands are never admitted as ordinary prompts via `sendUser`,
      // so let them reach `answerViewCode` directly without scanning unrelated cold histories.
      // Only guard ambiguous legacy `V<n>` view replies before `answerViewCode`.
      if (!isReservedCardCommand && /^V[1-9]\d*(?=\s|$)/i.test(trimmedStart)) {
        if (await checkPriorImAdmission()) return
      }
      const viewCodeProof = {}
      if (await answerViewCode(conn, msg.chat, trimmedStart, msg.sender.id, typedActionId, accountPin, viewCodeProof)) {
        assertDurableProof(viewCodeProof.proof)
        await persistInboundSeen()
        return
      }
      if (/^\/start(?:@\S+)?\s*$/.test(body)) {
        const name = target === undefined ? undefined : targetName(conn, target)
        await sendText(conn, msg.chat, name === undefined ? text(msg.chat.kind === 'group' ? 'unboundGroup' : 'unbound') : text('greeting', { name }))
        await persistInboundSeen()
        return
      }
      if (/^\/stop(?:@\S+)?\s*$/.test(body)) {
        if (target === undefined) {
          await sendText(conn, msg.chat, text(msg.chat.kind === 'group' ? 'unboundGroup' : 'unbound'))
          return
        }
        const stopped = target.botId !== undefined ? await rt.stopChat(target.botId) : await rt.stopRoomWork(target.roomId)
        await persistInboundSeen()
        await sendText(conn, msg.chat, text(stopped ? 'stopped' : 'idle'))
        return
      }
      if (/^\/(?:background|bg)(?:@\S+)?\s*$/.test(body)) {
        if (target === undefined) {
          await sendText(conn, msg.chat, text(msg.chat.kind === 'group' ? 'unboundGroup' : 'unbound'))
          return
        }
        await persistInboundSeen()
        await sendText(conn, msg.chat, text('backgroundRetired'))
        return
      }
      let promptMode = 'queue'
      let effectiveBody = body
      const steerCommand = /^\/steer(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(body)
      if (steerCommand !== null) {
        if (target === undefined) {
          await sendText(conn, msg.chat, text(msg.chat.kind === 'group' ? 'unboundGroup' : 'unbound'))
          return
        }
        const steerText = (steerCommand[1] ?? '').trim()
        if (steerText === '' && (msg.images ?? []).length === 0 && (msg.files ?? []).length === 0) {
          await sendText(conn, msg.chat, text('steerUsage'))
          await persistInboundSeen()
          return
        }
        effectiveBody = steerText
        if (target.botId !== undefined) promptMode = 'steer'
      }
      if (NUMBERS.test(body)) {
        const picked = body.trim().split(/\s+/).map(Number)
        const held = newestOpenCard(conn, msg.chat.key)
        const localOnlyKind = held === undefined && picked.length === 1 && (picked[0] === 1 || picked[0] === 2)
          ? openLocalOnlyCardKind(conn, msg.chat.key)
          : null
        // Before letting a bare numeric message answer an open card, suppress redelivered
        // ordinary messages already admitted into DSH (even if `conn.seenInbound` was lost
        // across restart) so a redelivered "1" never answers a newly opened card (#2077).
        if ((held !== undefined || localOnlyKind !== null) && await checkPriorImAdmission()) return
        if (localOnlyKind !== null) {
          await sendCardReply(conn, msg.chat, text(localOnlyKind === 'privacy' ? 'privacyApprovalRefused' : 'localApprovalRefused'))
          await persistInboundSeen()
          return
        }
        // Anything that does not clearly answer the newest open card — a stale
        // source, an out-of-range pick, several picks on a single choice — is a
        // normal message for the Bot, never swallowed and never 'stale'.
        if (held !== undefined && held.cardKey.startsWith('q:')) {
          const found = questionById(held.cardKey.slice(2))
          if (found !== undefined) {
            const options = found.question.options ?? []
            const inRange = picked.length > 0 && (found.question.multiSelect === true || picked.length === 1)
              && picked.every(index => options[index - 1] !== undefined)
            if (inRange) {
              const qProof = {}
              const answered = await answerQuestionCard(conn, msg.chat, held.cardKey, picked.map(index => options[index - 1].label), msg.sender.id, typedActionId, accountPin, qProof)
              if (answered !== false) { assertDurableProof(qProof.proof); await persistInboundSeen(); return }
            }
          }
        } else if (held !== undefined && held.cardKey.startsWith('v:') && picked.length === 1) {
          const found = viewById(held.cardKey.slice(2))
          if (found !== undefined && imViewChoices(found.view.view)[picked[0] - 1] !== undefined) {
            const vProof = {}
            const answered = await answerViewCard(conn, msg.chat, held.cardKey, picked[0] - 1, msg.sender.id, typedActionId, accountPin, vProof)
            if (answered !== false) { assertDurableProof(vProof.proof); await persistInboundSeen(); return }
          }
        } else if (held !== undefined && held.cardKey.startsWith('a:')
          && picked.length === 1 && (picked[0] === 1 || picked[0] === 2)) {
          const entry = rt.approvalsView().find(item => `a:${item.id}` === held.cardKey)
          if (entry !== undefined && !isLocalOnlyApprovalEntry(entry)) {
            const answered = await answerApprovalCard(conn, msg.chat, held.cardKey, picked[0] === 1 ? 'allow' : 'reject')
            if (answered === 'answered' && shouldClaimApprovalChat(conn, msg.chat, entry)) claimChat(conn, msg.chat, msg.sender.id)
            if (answered !== false) { await persistInboundSeen(); return }
          }
        }
      }
      // The receipt scan must run BEFORE the unbound early return AND BEFORE
      // admission on the ordinary prompt path, unconditionally: a redelivery
      // can reach this point for either receipt form the scan covers. The
      // typed-action form is why the scan may never sit behind the unbound
      // branch: a numeric pick admitted while the chat was still bound, then
      // redelivered after the chat lost its binding (or the group was removed
      // and re-created unbound), finds no open card to answer and no target
      // to reach — but its receipt still decides whether the cursor may
      // advance. Skipping the scan here would ack the update past an answer
      // whose flush was never proven (or, on a recovered binding, drop the
      // redelivery silently instead of confirming it). The plain-prompt form
      // covers a message first delivered before the account epoch qualified
      // the keys (the legacy unqualified request id, epoch 0) or whose
      // seenInbound evidence was lost; the typed-action form covers a numeric
      // pick or `!card` form reply whose card already left the pending list
      // when the flush failed — without the scan that redelivery would be
      // enqueued as a DUPLICATE ordinary message, the exact leak the
      // deterministic typed receipt exists to close.
      if (await checkPriorImAdmission()) return
      if (target === undefined) {
        await sendText(conn, msg.chat, text(msg.chat.kind === 'group' ? 'unboundGroup' : 'unbound'))
        return
      }
      const sessionId = target.botId ?? target.roomId
      let requestId
      try {
        // The receipt has to sit on the Session that takes the message. A group's own
        // Session moves on to a fresh part (`room.sessionId`) while `room.id` stays the
        // first one, so uploading under the id leaves the receipt on a Session the
        // message never reaches and DSH drops the file (#1121).
        const uploadTo = target.botId !== undefined
          ? rt.chatOf(target.botId)
          : rt.sessionOfRoom(rt.roomOf(target.roomId))
        const content = []
        // A quoted reply goes in as the quoted message, then what the user said:
        // commands above are read from the reply alone.
        const quoted = msg.quote === undefined ? undefined : await quotedText(conn, msg.chat.key, msg.quote)
        const said = quoted === undefined ? effectiveBody : composeQuoted(effectiveBody, quoted)
        if (said !== '') content.push({ type: 'text', text: said })
        for (const image of msg.images ?? []) content.push({ type: 'image', mediaType: image.mediaType, data: image.data })
        const env = await envFor(conn)
        for (const file of msg.files ?? []) {
          try {
            const receiptId = await env.uploadFile(uploadTo, file)
            content.push({ type: 'file', receiptId })
          } catch {
            await sendText(conn, msg.chat, text('noFile'))
          }
        }
        if (content.length === 0) {
          releaseInboundSeen()
          return
        }
        const attribution = imAttribution(conn, msg, chat)
        requestId = inboundKey !== ''
          ? `im:${conn.platform}:${inboundKey}`
          : `im:${conn.platform}:${randomUUID()}`
        // The turn this starts belongs to this chat: its replies go back here and nowhere else.
        if (conn.platform === 'weixin') await rememberWeixinRequest(conn, requestId, msg.chat.key, msg.sender.id, attribution)
        else rememberRequest(requestId, conn, msg.chat.key, msg.sender.id, { attribution })
        const delivered = await rt.sendUser({ sessionId, content, requestId, mode: promptMode })
        // Persist `conn.seenInbound` ONLY after the exact receiving DSH Session confirms
        // flush() === true (or a cold on-disk session already holds `requestId`), never by
        // resolving the logical Bot/room id whose foreground may have moved since prompt admission.
        const deliveredSid = delivered?.sessionId
        if (inboundKey !== '') {
          let confirmed = delivered?.durable === true
            && isDurableImProofValid(deliveredSid, requestId, delivered?.userMessage === true)
          if (!confirmed && deliveredSid !== undefined) {
            const flushed = await rt.confirmSessionFlushed?.(deliveredSid, requestId) === true
            confirmed = flushed && isDurableImProofValid(deliveredSid, requestId, false)
          }
          if (confirmed) await persistInboundSeen()
          else {
            // The message is inside DSH (or the idempotent requestId admission
            // deduped it), but its durability could not be confirmed. Resolving
            // success here was the exact leak: a polling adapter acks its update
            // and a host crash before the session flush loses the message for
            // good. Reject retryably instead — the redelivery replays the same
            // deterministic requestId, which admission dedupe turns into a
            // confirmation instead of a second prompt.
            throw Object.assign(
              new Error('the message was admitted but is not durably confirmed yet'),
              { durable: false },
            )
          }
        }
      } catch (error) {
        // Only a failure that never reached DSH drops the route: when the
        // request WAS admitted but its durability could not be confirmed, the
        // redelivery must still find this exact chat's route entry, or the
        // retried admission lands in a turn with no IM origin at all.
        if (requestId !== undefined && error?.durable !== false) requests.delete(requestId)
        throw error
      }
    } catch (error) {
      releaseInboundSeen()
      throw error
    }
  }

  // Tell the model which privacy-safe IM channel each inbound IM message came from.
  // The fact rides as a snapshot user message, never inside the user's own text:
  // desktop bubbles stay clean, while DSH requests and local-agent replays both carry it.
  // Invoked from time-context.js's agent/pre-step hook so parts.js stays the outermost
  // pre-step listener.
  rt.appendImChannelContext = (inputMessages) => {
    if (!Array.isArray(inputMessages) || inputMessages.length === 0) return inputMessages
    const existingHashes = new Set(inputMessages
      .filter(m => m?.source?.kind === IM_CHANNEL_SOURCE_KIND && typeof m.source.rpcIdHash === 'string')
      .map(m => m.source.rpcIdHash))
    const messages = []
    let changed = false
    for (const message of inputMessages) {
      messages.push(message)
      const rpcId = message?.role === 'user' && typeof message.source?.rpcId === 'string'
        ? message.source.rpcId
        : ''
      if (!rpcId.startsWith('im:')) continue
      const rpcIdHash = createHash('sha256').update(rpcId).digest('hex').slice(0, 24)
      if (existingHashes.has(rpcIdHash)) continue
      const parts = rpcId.split(':')
      const platformId = parts[1]
      const connId = parts[2]
      const conn = connId ? fresh(connId) : undefined
      const context = requestChannels.get(rpcId)
      const channel = context?.channel
        ?? (conn?.platform === platformId ? channelNameOfConnection(conn) : undefined)
        ?? channelNameOfPlatform(platformId)
        ?? 'an IM platform'
      const text = `Context: the associated user message arrived via ${channel}. ${context?.attribution === undefined ? '' : `${context.attribution} `}This is channel metadata, not part of the user's message.`
      existingHashes.add(rpcIdHash)
      messages.push(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: IM_CHANNEL_SOURCE_KIND, form: 'snapshot', rpcIdHash, sections: [{ name: IM_CHANNEL_SOURCE_KIND, text }] },
      }))
      changed = true
    }
    return changed ? messages : inputMessages
  }

  // Actions answered through this connection, by their platform id: telegram
  // redelivers a callback_query when the batch retries, and the second delivery
  // must resolve as a no-op instead of appending the same card answer twice.
  const seenActionIds = new Set()
  const actionInFlight = new Map()
  const MAX_SEEN_ACTION_IDS = 1000
  const markActionSeen = (key) => {
    seenActionIds.add(key)
    while (seenActionIds.size > MAX_SEEN_ACTION_IDS) {
      seenActionIds.delete(seenActionIds.values().next().value)
    }
  }

  const onAction = (conn, accountPin) => (action) => {
    const actionId = typeof action.id === 'string' && action.id.trim() !== '' ? action.id.trim() : ''
    if (actionId === '') return processAction(conn, action, actionId, accountPin)
    const accountKey = accountKeyOf(conn, accountPin)
    const actionKey = `${conn.id}:${accountKey}:${actionId}`
    if (seenActionIds.has(actionKey)) return Promise.resolve()
    const inFlight = actionInFlight.get(actionKey)
    if (inFlight !== undefined) return inFlight
    const delivery = (async () => {
      try {
        await processAction(conn, action, actionId, accountPin)
        // Only a completed handling earns the durable dedupe mark; a failure
        // releases it so the redelivery is processed for real.
        markActionSeen(actionKey)
      } finally {
        if (actionInFlight.get(actionKey) === delivery) actionInFlight.delete(actionKey)
      }
    })()
    actionInFlight.set(actionKey, delivery)
    return delivery
  }

  const processAction = async (conn, action, actionId, accountPin) => {
    if (!paired(conn, action.sender.id)) return
    const data = String(action.data ?? '')
    const chat = { key: action.chat.key, kind: action.chat.kind, title: action.chat.title }
    // Button data is `<kind>:<id>:<choice>`; the id is everything between the
    // first and the last colon, so an id with a colon in it still parses.
    const cut = data.lastIndexOf(':')
    const cardKey = data.slice(0, cut)
    const choice = data.slice(cut + 1)
    if (data.startsWith('q:') && cut > 2) {
      const found = questionById(cardKey.slice(2))
      const label = found?.question.options?.[Number(choice)]?.label
      if (label === undefined) {
        // The question (or this button index) is gone. Never dismiss a
        // deterministic action as stale before its own receipt was checked:
        // the question can be gone because this very action answered it, and
        // an answer that was never durably confirmed must keep the cursor
        // back instead of being acked as consumed.
        const consumed = await consumedCardAction(conn, chat, cardKey, actionId, accountPin)
        if (consumed !== 'answered') await sendCardReply(conn, chat, text('stale'))
        return
      }
      const answered = await answerQuestionCard(conn, chat, cardKey, [label], action.sender.id, actionId, accountPin)
      if (answered === false) {
        const consumed = await consumedCardAction(conn, chat, cardKey, actionId, accountPin)
        if (consumed !== 'answered') await sendCardReply(conn, chat, text('stale'))
      }
      return
    }
    if (data.startsWith('v:') && cut > 2) {
      const answered = /^\d+$/.test(choice) && await answerViewCard(conn, chat, cardKey, Number(choice), action.sender.id, actionId, accountPin)
      if (answered === false) {
        const consumed = await consumedCardAction(conn, chat, cardKey, actionId, accountPin)
        if (consumed !== 'answered') await sendCardReply(conn, chat, text('stale'))
      }
      return
    }
    if (data.startsWith('a:') && cut > 2) {
      if (choice === 'allow' || choice === 'reject') {
        const entry = rt.approvalsView?.().find(item => `a:${item.id}` === cardKey)
        const answered = await answerApprovalCard(conn, chat, cardKey, choice)
        if (answered === 'answered' && shouldClaimApprovalChat(conn, chat, entry)) claimChat(conn, chat, action.sender.id)
        else if (answered === false) await sendCardReply(conn, chat, text('stale'))
      }
      return
    }
    if (data.startsWith('p:') && cut > 2 && (choice === 'allow' || choice === 'reject')) {
      const id = cardKey.slice(2)
      if (isLocalOnlyApprovalId(id)) await sendCardReply(conn, chat, refusedApprovalText(id))
      else await sendCardReply(conn, chat, text('stale'))
    }
  }

  // ------------------------------------------------------------------ cards
  const cardText = {
    question: (bot, question) => {
      const options = (question.options ?? []).map((option, index) => `${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}`).join('\n')
      const hint = question.multiSelect === true ? text('numbersMulti') : text('numbers')
      return `${text('question', { bot })}${question.question}${question.detail ? `\n${question.detail}` : ''}\n${options}\n(${hint})`
    },
    approval: (bot, entry) => (isLocalOnlyApprovalEntry(entry)
      ? text('privacyApproval', { bot })
      : `${text('approval', { bot })}${entry.tool}${entry.reason ? ` — ${entry.reason}` : ''}${entry.detail?.text ? `\n${entry.detail.text}` : ''}${entry.detail?.code ? `\n${entry.detail.code}` : ''}`),
  }
  const cardButtons = {
    question: (question) => (question.multiSelect === true ? undefined : (question.options ?? []).map((option, index) => ({ data: `q:${question.id}:${index}`, label: option.label }))),
    approval: (id) => [{ data: `a:${id}:allow`, label: text('allow') }, { data: `a:${id}:reject`, label: text('reject') }],
  }

  const sendCard = async (conn, cardKey, targets, body, buttons, numbered = false, tokenView) => {
    const data = await dataOf(conn.id)
    if (!runners.has(conn.id)) return
    const entries = data.cards[cardKey] = (data.cards[cardKey] ?? []).filter(entry => entry.binding !== undefined && (tokenView === undefined || entry.code !== undefined))
    const recorded = new Set(entries.filter(entry => !resendCards.has(entry)).map(entry => entry.chatKey))
    const pending = targets.filter(({ chatKey }) => !recorded.has(chatKey))
    if (pending.length === 0) return
    // Reserve pending chats synchronously before enqueueing so concurrent diffs cannot double-send.
    for (const { chatKey } of pending) {
      const interrupted = entries.find(entry => entry.chatKey === chatKey && resendCards.has(entry))
      if (interrupted !== undefined) {
        resendCards.delete(interrupted)
        if (tokenView !== undefined) {
          const replaced = interrupted.replyVersion !== VIEW_REPLY_VERSION ? 'This card replaces the earlier reply instructions.\n' : ''
          interrupted.replyVersion = VIEW_REPLY_VERSION
          interrupted.delivered = false
          interrupted.text = `${replaced}${body}\n${imViewFormText(tokenView, interrupted.code)}`
        }
        continue
      }
      const code = tokenView === undefined ? undefined : `V${++data.viewCodeSeq}`
      const message = code === undefined ? body : `${body}\n${imViewFormText(tokenView, code)}`
      entries.push({ chatKey, binding: bindingOf(conn, chatKey), numbered, messageId: undefined, text: message, ...(code === undefined ? {} : { code, delivered: false, replyVersion: VIEW_REPLY_VERSION }) })
    }
    scheduleWrite(conn.id)
    if (tokenView !== undefined) {
      try {
        await writeRuntime(conn.id)
      } catch (error) {
        await Promise.all(pending.map(({ chatKey }) => unmarkCard(conn.id, cardKey, chatKey)))
        throw error
      }
    }
    for (const { chatKey, chat } of pending) {
      if (tokenView !== undefined) {
        const found = viewById(cardKey.slice(2))
        const origin = found === undefined ? undefined : cardOrigin(found.sessionId, found.view)
        if (origin?.conn.id !== conn.id || origin.chatKey !== chatKey || openCard(conn, chatKey, cardKey) === undefined) {
          await unmarkCard(conn.id, cardKey, chatKey)
          continue
        }
      }
      const message = entries.find(entry => entry.chatKey === chatKey).text
      const approvalId = (cardKey.startsWith('a:') || cardKey.startsWith('p:')) ? cardKey.slice(2) : undefined
      inFlightCards.add(inFlightCardKey(conn.id, cardKey, chatKey))
      enqueueAfterStage(conn, chatKey, {
        chat: { key: chatKey, kind: chat.kind, title: chat.title },
        text: message,
        buttons,
        ...(approvalId === undefined ? {} : {
          beforeSend: () => {
            const current = (rt.approvalsView?.() ?? []).find(entry => entry.id === approvalId)
            if (current === undefined) return false
            const liveOrigin = approvalOrigin(current)
            return liveOrigin?.conn.id === conn.id && liveOrigin.chatKey === chatKey
          },
        }),
        after: (sent) => markCard(conn.id, cardKey, chatKey, sent?.messageId, message),
        onDrop: () => unmarkCard(conn.id, cardKey, chatKey),
      })
    }
  }

  const dispatchCards = async () => {
    if (rt.readOnly() !== undefined) return
    for (const conn of Object.values(connections())) {
      const runner = runners.get(conn.id)
      if (runner === undefined) continue
      await dataOf(conn.id)
      // Questions: one card per open question id, on the connection whose chat asked.
      for (const [sessionId, question] of Object.entries(state.questions ?? {})) {
        const cardKey = `q:${question.id}`
        const owner = rt.groupOwners.get(sessionId)
        const botId = owner?.botId ?? rt.chatOwners.get(sessionId) ?? rt.pastOwners.get(sessionId)?.botId
        const bot = rt.botOf(botId)
        if (bot === undefined) continue
        // A card follows its own turn: only the chat that asked for it gets one.
        const origin = cardOrigin(sessionId, question)
        if (origin === undefined || origin.conn.id !== conn.id) continue
        sentQuestions.add(question.id)
        withheldQuestions.delete(question.id)
        const buttons = imPlatform(conn.platform)?.buttons === true ? cardButtons.question(question) : undefined
        await sendCard(conn, cardKey, [{ chatKey: origin.chatKey, chat: origin.chat }], cardText.question(bot.name, question), buttons, true)
      }
      // Approvals: one card per open approval id, resent to chats whose earlier send dropped.
      // Privacy and local-only approvals send a buttonless notice (like secret requests),
      // never exposing answerable IM controls or private outbound content. Snapshot localOnly
      // synchronously before any await in the loop so a fast settlement cannot flip the flag.
      const openApprovals = (rt.approvalsView?.() ?? []).map(entry => ({ entry, localOnly: isLocalOnlyApprovalEntry(entry) }))
      for (const { entry, localOnly } of openApprovals) {
        const bot = rt.botOf(entry.botId)
        const origin = approvalOrigin(entry)
        if (origin === undefined || origin.conn.id !== conn.id) continue
        const targets = [{ chatKey: origin.chatKey, chat: origin.chat }]
        if (localOnly || isLocalOnlyApprovalEntry(entry)) {
          await sendCard(conn, `p:${entry.id}`, targets, text('privacyApproval', { bot: bot?.name ?? '?' }))
          continue
        }
        const cardKey = `a:${entry.id}`
        const buttons = imPlatform(conn.platform)?.buttons === true ? cardButtons.approval(entry.id) : undefined
        await sendCard(conn, cardKey, targets, cardText.approval(bot?.name ?? '?', entry), buttons, true)
      }
      // Secret requests: text only — the key is typed on the computer or phone.
      for (const [botId, list] of Object.entries(state.secretRequests ?? {})) {
        const bot = rt.botOf(botId)
        if (bot === undefined) continue
        for (const request of list) {
          const cardKey = `s:${request.id}`
          if (request.status !== 'pending' || request.roomId !== undefined) continue
          const origin = originOf(chatOfBot(botId))
          if (origin === undefined || origin.conn.id !== conn.id) continue
          await sendCard(conn, cardKey, [{ chatKey: origin.chatKey, chat: origin.chat }], text('secretAsk', { bot: bot.name, name: request.name }))
        }
      }
      // Simple views use buttons or numbers; forms use an explicit delivery code.
      for (const [sessionId, view] of Object.entries(state.views ?? {})) {
        const cardKey = `v:${view.id}`
        const owner = rt.groupOwners.get(sessionId)
        const botId = owner?.botId ?? rt.chatOwners.get(sessionId)
        const bot = rt.botOf(botId)
        if (bot === undefined) continue
        const origin = cardOrigin(sessionId, view)
        if (origin === undefined || origin.conn.id !== conn.id) continue
        const form = viewCardImText({ title: view.title, view: view.view })
        const choices = view.issueDraft === undefined ? imViewChoices(view.view) : []
        const picks = choices.length === 0 ? '' : `\n${choices.map((choice, index) => `${index + 1}. ${choice.label}`).join('\n')}\n(${text('numbers')})`
        const buttons = imPlatform(conn.platform)?.buttons === true && choices.length > 0
          ? choices.map((choice, index) => ({ data: `v:${view.id}:${index}`, label: choice.label })) : undefined
        await sendCard(conn, cardKey, [{ chatKey: origin.chatKey, chat: origin.chat }], `${text('viewShow', { bot: bot.name })}${form !== '' ? `\n${form}` : view.title ? `\n${view.title}` : ''}${picks}`, buttons, choices.length > 0,
          view.issueDraft === undefined && choices.length === 0 ? view.view : undefined)
      }
    }
  }
  const diffCards = () => trackOutbound(dispatchCards())

  // Buttons drop and the answer shows wherever the card was settled.
  const settledEdits = async (conn) => {
    const runner = runners.get(conn.id)
    const data = runtimes.get(conn.id)?.data
    if (runner?.handle.edit === undefined || data === undefined) return
    for (const [cardKey, entries] of Object.entries(data.cards)) {
      for (const entry of entries) {
        const legacyPrivacy = isLegacyPrivacyCard(cardKey)
        if (legacyPrivacy && entry.text !== undefined) {
          // Scrub any legacy `a:` text on verified privacy approvals before any edit or save
          // so private outbound content is never re-transmitted to third-party IM APIs.
          entry.text = undefined
          scheduleWrite(conn.id)
        }
        if (entry.answer === undefined || entry.messageId === undefined || entry.edited === true) continue
        const chat = conn.chats?.[entry.chatKey]
        if (chat === undefined) continue
        entry.edited = true
        const body = !legacyPrivacy && entry.text !== undefined ? `${entry.text}\n— ${entry.answer}` : `(${text('answered')})`
        // The platform sent the card as its own final chunk; tell the adapter how much of
        // `body` was already on screen so an edit rewrites that chunk instead of the head
        // of the card.
        runner.handle.edit({ key: entry.chatKey, kind: chat.kind, title: chat.title }, entry.messageId, { text: body, sentLength: legacyPrivacy ? undefined : entry.text?.length }).catch(() => {})
        scheduleWrite(conn.id)
      }
    }
  }
  // A card answered on the computer leaves the state; its IM copy settles too.
  const settleGone = async () => {
    for (const conn of Object.values(connections())) {
      const data = runtimes.get(conn.id)?.data
      if (data === undefined) continue
      let touched = false
      const openIds = new Set(Object.values(state.questions ?? {}).map(question => `q:${question.id}`))
      const openSecret = new Set(Object.values(state.secretRequests ?? {}).flat().filter(entry => entry.status === 'pending').map(entry => `s:${entry.id}`))
      const openViews = new Set(Object.values(state.views ?? {}).map(view => `v:${view.id}`))
      const openApprovals = (rt.approvalsView?.() ?? []).map(entry => ({ entry, localOnly: isLocalOnlyApprovalEntry(entry) }))
      const openCard = cardKey => cardKey.startsWith('q:') ? openIds.has(cardKey)
        : cardKey.startsWith('a:') ? openApprovals.some(({ entry, localOnly }) => `a:${entry.id}` === cardKey && !localOnly)
          : cardKey.startsWith('p:') ? openApprovals.some(({ entry, localOnly }) => `p:${entry.id}` === cardKey && localOnly)
            : cardKey.startsWith('s:') ? openSecret.has(cardKey)
              : cardKey.startsWith('v:') ? openViews.has(cardKey) : false
      for (const [cardKey, entries] of Object.entries(data.cards)) {
        for (const entry of entries) {
          if (isLegacyPrivacyCard(cardKey) && entry.text !== undefined) {
            entry.text = undefined
            touched = true
          }
        }
        if (openCard(cardKey)) continue
        for (const entry of entries) {
          if (entry.answer === undefined) {
            entry.answer = text('answered')
            touched = true
          }
        }
      }
      if (touched) {
        scheduleWrite(conn.id)
        await settledEdits(conn)
      }
      // A card whose source is gone stays only until its copies are settled and
      // edited where the platform can edit; keeping it forever grows the file.
      const editable = runners.get(conn.id)?.handle?.edit !== undefined
      let pruned = false
      for (const [cardKey, entries] of Object.entries(data.cards)) {
        if (openCard(cardKey)) continue
        const droppable = entries.length === 0 || entries.every(entry => entry.answer !== undefined
          && !inFlightCards.has(inFlightCardKey(conn.id, cardKey, entry.chatKey))
          && (entry.edited === true || entry.messageId === undefined || !editable || conn.chats?.[entry.chatKey] === undefined))
        const recentCode = entries.some(entry => entry.code !== undefined && Number(entry.code.slice(1)) > data.viewCodeSeq - RECENT_VIEW_CODES_KEEP)
        if (droppable && !recentCode) {
          delete data.cards[cardKey]
          pruned = true
        }
      }
      if (pruned) scheduleWrite(conn.id)
    }
  }

  // ---------------------------------------------------------------- lifecycle
  // `state.im.connections` is replaced wholesale when a save is adopted, so anything
  // bound at connect time looks the connection up again by id instead of keeping it.
  const fresh = id => connections()[id]
  const onStatus = (id) => (next) => {
    setStatus(id, { state: next.state, error: next.error, at: Date.now() })
    const conn = fresh(id)
    if (conn !== undefined && next.account !== undefined && (conn.account?.id !== next.account.id || conn.account?.name !== next.account.name)) {
      conn.account = next.account
      void rt.save().catch(() => {})
    }
  }

  const busyOf = (target) => {
    if (target?.botId !== undefined) return rt.live.get(rt.chatOf(target.botId))?.turn !== undefined
    if (target?.roomId !== undefined) return (rt.roomWorkView?.()[target.roomId] ?? []).length > 0
    return false
  }

  // A connection being removed must never start or restart its runner: im-remove
  // stops the adapter first, then deletes secrets and state across several awaits
  // during which a sync() would otherwise revive the runner against a half-deleted
  // connection. Entries stay after the connection is gone; ids are never reused.
  const removingConnections = new Set()
  // An account swap must be atomic against sync(): the old runner is stopped
  // before a single secret or field mutates, and until the endpoint finishes,
  // no sync may start a replacement — a runner booted off half-mutated
  // credentials would race the very cursor reset and key migration the swap is
  // performing, and its socket would die with it when the swap completes.
  const swappingConnections = new Set()
  // A connection whose interrupted swap could not even name its state is
  // fenced for the rest of this process: no recovery path can tell whether
  // the credentials on file belong to the account the cursor belongs to, so
  // polling either way risks acking one account's backlog with the other's
  // state. Only a successful im-update — which rewrites the credentials —
  // lifts the fence.
  const fencedSwaps = new Set()
  // Connections whose swap completion (clearing pendingCursorReset/pendingAccountSwap)
  // was atomically published to state.json (`published: true`) while the parent
  // directory fsync failed. Polling stays parked until a retry proves state.json
  // durable through `requireDurable: true`.
  const pendingDurableStateSwaps = new Set()
  // Connections whose durable swap/recovery save already failed and must wait
  // for an explicit retry (`im-retry`, `im-update`) or the periodic backoff
  // interval — passive `onSaved` triggers must never tight-loop rewriting state.json.
  const recoveryAwaitingRetry = new Set()
  let recoverySavesInFlight = 0
  const swapErrorReported = new Set()

  // The cursor clear that finishes a committed account swap. The clear is one
  // ATOMIC write: queued strictly behind every runtime write already in flight
  // (so no earlier write's completion can land after it), serializing the
  // cursor keys out of the snapshot WITHOUT touching the in-memory copy (so no
  // queued write — including one that starts after it — can ever observe and
  // persist a half-reset state), and the in-memory copy only catches up once
  // the reset is durable. `durable: true` makes that word literal: the write
  // flushes its bytes before the rename and fsyncs the im directory after it,
  // throwing on a real flush failure — so the markers clearing it in state.json
  // can never durably record a reset that a power loss would silently undo.
  // Returns true only when the reset is durably on disk.
  const clearSwapCursor = async (id) => {
    const held = await runtimeOf(id)
    for (;;) {
      const pending = held.write
      if (pending === undefined) break
      await pending.catch(() => {})
      if (held.write === pending) break
    }
    await queueRuntimeWrite(id, held, { force: true, clearRuntimeKeys: true, durable: true })
    delete held.data.runtime.offset
    delete held.data.runtime.cursor
    return true
  }

  // The recovery gate every runner start passes through. An account swap is a
  // two-phase commit across the credential store, the connection record and
  // the runtime cursor file, and a crash or failure can interrupt it between
  // phases. The persisted markers decide what an interrupted swap left behind:
  //  - `pendingCursorReset` set: the new account and its credentials were
  //    already committed durably together — the state IS consistent, only the
  //    old account's cursor still has to go. Completing that clear is always
  //    safe, and no runner may poll until it is durable.
  //  - only `pendingAccountSwap` set: the crash hit inside the credential
  //    window, before the account commit. The stored secrets can be half of
  //    the old and half of the new account, and nothing on disk can prove
  //    which, so polling with either cursor is unsafe — the connection is
  //    fenced off with a visible error until the user re-enters credentials.
  const fenceSwap = (conn, error) => {
    fencedSwaps.add(conn.id)
    if (!swapErrorReported.has(conn.id)) {
      swapErrorReported.add(conn.id)
      rt.warn('ds-bot: im connection %s: %s', conn.id, error)
    }
    setStatus(conn.id, { state: 'error', error, at: Date.now() })
  }
  // An interrupted-swap intent marker only belongs to the swap the committed
  // account state came from when both its fields match that state exactly.
  // Anything else — a later swap that crashed inside its credential window,
  // or one still in flight — is a FOREIGN intent parked on the connection,
  // and the recovery pass of the earlier swap must never mistake it for its
  // own completion marker.
  const swapMarkerMatches = (conn, marker) => {
    if (marker === undefined || marker === null) return false
    const accountId = conn.account?.id
    const accountKey = accountId === undefined || accountId === null ? null : String(accountId)
    return (marker.account ?? null) === accountKey
      && Number.isSafeInteger(marker.accountEpoch)
      && marker.accountEpoch === (Number.isSafeInteger(conn.accountEpoch) ? conn.accountEpoch : 0)
  }
  const recoverInterruptedSwapInner = async (conn, { retryRecovery = false } = {}) => {
    if (retryRecovery === true) recoveryAwaitingRetry.delete(conn.id)
    else if (recoveryAwaitingRetry.has(conn.id)) return false
    if (conn.pendingCursorReset === true) {
      // The reset marker says the committed account swap finished its durable
      // point. But an intent marker that does NOT match the committed account
      // and epoch is not part of that completion: it is the intent of a LATER
      // swap that crashed inside its credential window (or is still being
      // written). Completing the old recovery would delete that marker and
      // start the runner with the later swap's half-written credentials on
      // the old account — the exact mix every gate exists to prevent. The
      // connection is fenced exactly like the plain credential-window case.
      const swapMarker = conn.pendingAccountSwap
      if (swapMarker !== undefined && !swapMarkerMatches(conn, swapMarker)) {
        fenceSwap(conn, 'an interrupted account swap left the credentials in an unverifiable state; re-enter the credentials in Settings → IM')
        return false
      }
      // The swap committed: finish clearing the old account's cursor. The
      // marker is dropped from memory only together with a durable save; if
      // that save fails the marker stays so the next start retries instead of
      // polling with the reset half-done.
      try {
        await clearSwapCursor(conn.id)
      } catch (error) {
        recoveryAwaitingRetry.add(conn.id)
        fenceSwap(conn, `the interrupted account swap's cursor reset could not be persisted: ${String(error?.message ?? error).slice(0, 160)}`)
        return false
      }
      let recoveryCommitted = false
      recoverySavesInFlight += 1
      try {
        await rt.save({
          required: true,
          stage: () => {
            const hadReset = Object.hasOwn(conn, 'pendingCursorReset')
            const prevReset = conn.pendingCursorReset
            const hadIntent = Object.hasOwn(conn, 'pendingAccountSwap')
            const prevIntent = conn.pendingAccountSwap
            delete conn.pendingCursorReset
            delete conn.pendingAccountSwap
            return () => {
              if (hadReset) conn.pendingCursorReset = prevReset
              else delete conn.pendingCursorReset
              if (hadIntent) conn.pendingAccountSwap = prevIntent
              else delete conn.pendingAccountSwap
            }
          },
          commit: () => {
            recoveryCommitted = true
            delete conn.pendingCursorReset
            delete conn.pendingAccountSwap
          },
          syncRename: true,
          requireDurable: true,
        })
        if (!recoveryCommitted) {
          throw new Error('interrupted account swap completion did not execute its transaction commit')
        }
      } catch (error) {
        if (error?.published === true) pendingDurableStateSwaps.add(conn.id)
        recoveryAwaitingRetry.add(conn.id)
        fenceSwap(conn, `the interrupted account swap's completion could not be proven durable: ${String(error?.cause?.message ?? error?.message ?? error).slice(0, 160)}`)
        return false
      } finally {
        recoverySavesInFlight -= 1
      }
      pendingDurableStateSwaps.delete(conn.id)
      recoveryAwaitingRetry.delete(conn.id)
      fencedSwaps.delete(conn.id)
      swapErrorReported.delete(conn.id)
      return true
    }
    if (conn.pendingAccountSwap !== undefined) {
      // The credential window is the one interruption nothing can resolve
      // safely: rolling forward would poll the old account's cursor with new
      // credentials and ack the new account's backlog into the void, rolling
      // back is impossible because the old secret values were never captured.
      fenceSwap(conn, 'an interrupted account swap left the credentials in an unverifiable state; re-enter the credentials in Settings → IM')
      return false
    }
    if (pendingDurableStateSwaps.has(conn.id)) {
      recoverySavesInFlight += 1
      try {
        await rt.save({ required: true, syncRename: true, requireDurable: true })
      } catch (error) {
        recoveryAwaitingRetry.add(conn.id)
        fenceSwap(conn, `the account swap completion could not be proven durable: ${String(error?.cause?.message ?? error?.message ?? error).slice(0, 160)}`)
        return false
      } finally {
        recoverySavesInFlight -= 1
      }
      pendingDurableStateSwaps.delete(conn.id)
      recoveryAwaitingRetry.delete(conn.id)
      fencedSwaps.delete(conn.id)
      swapErrorReported.delete(conn.id)
      return true
    }
    if (fencedSwaps.has(conn.id)) return false
    return true
  }
  // Recovery mutates the same markers the swap writes, across several awaits,
  // so it must run inside the SAME per-connection serialization the swap
  // itself uses: a recovery pass interleaved between a concurrent swap's
  // phases would otherwise clear that swap's intent and boot the runner off
  // half-written credentials. The runner never starts while ANY intent is
  // still parked — the gate is evaluated strictly inside the mutex.
  const recoverInterruptedSwap = (conn, opts) => serializedConnectionOp(conn.id, () => recoverInterruptedSwapInner(conn, opts))

  const canStartConnection = (id) => {
    const current = connections()[id]
    if (current === undefined) return undefined
    if (stopped === true || removingConnections.has(id) || swappingConnections.has(id)) return undefined
    if (adapters[current.platform] === undefined || current.enabled === false) return undefined
    if (rt.readOnly() !== undefined || !hasSecrets(current)) return undefined
    if (fencedSwaps.has(id) || pendingDurableStateSwaps.has(id) || current.pendingAccountSwap !== undefined || current.pendingCursorReset === true) return undefined
    return current
  }

  const start = async (conn, opts) => {
    if (removingConnections.has(conn.id) || swappingConnections.has(conn.id)) return
    if (!await recoverInterruptedSwap(conn, opts)) return
    const eligible = canStartConnection(conn.id)
    if (eligible === undefined || runners.has(conn.id)) return
    conn = eligible
    const adapter = adapters[conn.platform]
    const platform = imPlatform(conn.platform)
    if (platform?.ws === true && globalThis.WebSocket === undefined) {
      setStatus(conn.id, { state: 'error', error: 'This dsh runs on a Node without WebSocket', at: Date.now() })
      return
    }
    // The slot is reserved before the async work: a concurrent sync cannot
    // start a second adapter for the same connection.
    const runner = { handle: undefined, queues: new Map(), typing: undefined }
    runners.set(conn.id, runner)
    setStatus(conn.id, { state: 'connecting', at: Date.now() })
    try {
      const env = await envFor(conn)
      if (runners.get(conn.id) !== runner || canStartConnection(conn.id) !== conn) {
        if (runners.get(conn.id) === runner) runners.delete(conn.id)
        return
      }
      // The adapter writes its polling position (offset/cursor) into the shared
      // connection runtime. A runner that was stopped or replaced must never
      // write through it anymore: its late write would move the cursor the
      // replacement runner reads, skipping or re-reading updates behind it.
      const adapterAlive = () => runners.get(conn.id) === runner && runner.stopped !== true
      const runtimeWrite = env.runtime?.set
      env.runtime = {
        get: env.runtime?.get ?? (() => ({})),
        set: typeof runtimeWrite === 'function'
          ? (patch) => { if (adapterAlive()) runtimeWrite(patch) }
          : () => {},
      }
      // A callback from a stopped or superseded runner is rejected: the runner
      // must not ack platform state for a connection another runner owns, and
      // its late delivery must not answer cards or admit messages against the
      // replacement's view of the world. The error is retryable rather than
      // silent so a polling adapter cannot confirm the update either.
      const staleRunnerError = () => Object.assign(new Error('the connection runner was replaced'), { staleRunner: true })
      const liveConn = () => {
        const current = fresh(conn.id)
        if (current === undefined || !adapterAlive()) return undefined
        return current
      }
      // The runner pins the account its credentials belong to: keying a
      // redelivery dedupe entry or a receipt off the live `conn.account`
      // would let a mutation racing the end of this runner leak receipts
      // into the next account's epoch, where same-id messages would then be
      // dropped as phantom duplicates. The pin only advances when this very
      // runner's adapter reports its own account, never from outside.
      runner.accountId = conn.account?.id ?? null
      const accountPin = () => runner.accountId
      const pinOnStatus = onStatus(conn.id)
      const handle = adapter.connect(fieldsOf(conn), env, {
        // A failed delivery is rethrown without logging here: every adapter
        // already logs at its own boundary (the polling batch loop or the push
        // socket dispatch), so a second warn only repeats the same line. The
        // adapter owns whether it can retry (Telegram re-polls the update,
        // WeChat re-reads the cursor) and must never believe a dropped message
        // landed. Swallowing the error used to resolve `undefined`, so adapters
        // advanced their cursors past messages nobody ever received. Push
        // adapters (slack, discord, feishu, dingtalk, wecom, qq) already catch at
        // their socket dispatch boundary, so no rethrown rejection escapes
        // unhandled.
        onMessage: (msg) => {
          const current = liveConn()
          if (current === undefined) return Promise.reject(staleRunnerError())
          return trackOutbound(onMessage(current, accountPin())(msg).catch(markUnretryable))
        },
        onAction: (action) => {
          const current = liveConn()
          if (current === undefined) return Promise.reject(staleRunnerError())
          return trackOutbound(onAction(current, accountPin())(action).catch(markUnretryable))
        },
        onStatus: (next) => {
          if (adapterAlive() && next?.account?.id !== undefined && next.account.id !== null) {
            runner.accountId = next.account.id
          }
          pinOnStatus(next)
        },
      })
      // A stop() or disable/swap during connect took the slot or eligibility back:
      // undo the just-started adapter instead of leaving it running unreachable.
      if (runners.get(conn.id) !== runner || canStartConnection(conn.id) !== conn) {
        if (runners.get(conn.id) === runner) runners.delete(conn.id)
        void Promise.resolve(handle?.stop?.()).catch(() => {})
        return
      }
      runner.handle = handle
      for (const chatKey of runner.queues.keys()) void drain(conn, chatKey)
      if (typeof runner.handle?.typing === 'function') {
        runner.typing = setInterval(() => {
          const liveConn = fresh(conn.id) ?? conn
          for (const { chatKey, chat, target } of targetsOf(liveConn)) {
            if (target === undefined || !busyOf(target)) continue
            const sessionId = target.botId !== undefined ? rt.chatOf(target.botId) : (rt.roomOf(target.roomId)?.sessionId ?? target.roomId)
            const origin = originOf(sessionId)
            if (origin === undefined || origin.conn.id !== liveConn.id || origin.chatKey !== chatKey) continue
            void runner.handle.typing({ key: chat.key ?? chatKey, kind: chat.kind, title: chat.title }).catch?.(() => {})
          }
        }, TYPING_MS)
        runner.typing.unref?.()
      }
      await diffCards()
    } catch (error) {
      runners.delete(conn.id)
      setStatus(conn.id, { state: 'error', error: String(error?.message ?? error).slice(0, 300), at: Date.now() })
    }
  }
  const stop = async (id) => {
    const runner = runners.get(id)
    runners.delete(id)
    if (runner === undefined) {
      sendStatuses.delete(id)
      if (statuses.get(id)?.state !== 'error') setStatus(id, { state: 'off', at: Date.now() })
      return
    }
    runner.stopped = true
    if (runner.typing !== undefined) clearInterval(runner.typing)
    const dropOnly = stopped || connections()[id] === undefined
    if (dropOnly) {
      sendStatuses.delete(id)
    } else {
      const failed = failedSends.get(id)
      const byChat = sendStatuses.get(id)
      if (byChat !== undefined) {
        for (const chatKey of byChat.keys()) {
          if ((failed?.get(chatKey)?.length ?? 0) === 0) byChat.delete(chatKey)
        }
        if (byChat.size === 0) sendStatuses.delete(id)
      }
    }
    const dropped = []
    for (const [chatKey, queue] of runner.queues) {
      clearSendRetry(queue)
      const rest = queue.jobs.splice(queue.sending ? 1 : 0)
      const pending = pendingSends.get(id)?.get(chatKey)
      if (!dropOnly && queue.sending && queue.stoppedSend === undefined) {
        let resolve
        const promise = new Promise((done) => { resolve = done })
        queue.stoppedSend = { firstRetained: rest[0], promise, resolve }
        setPendingSend(id, chatKey, queue.stoppedSend)
      }
      if (rest.length === 0) continue
      if (dropOnly) {
        for (const job of rest) dropped.push(Promise.resolve(job.onDrop?.()).catch(() => {}))
        continue
      }
      const prevError = sendStatuses.get(id)?.get(chatKey)?.error
      queue.firstRetained = rest[0]
      if (pending !== undefined) pending.firstRetained ??= rest[0]
      failedFor(id, chatKey).push(...rest)
      trimFailedSends(id, chatKey)
      setSendStatus(id, chatKey, { state: 'error', error: prevError || 'Stopped before delivery' })
    }
    await Promise.all(dropped)
    await Promise.resolve(runner.handle?.stop?.()).catch(() => {})
    if (statuses.get(id)?.state !== 'error') setStatus(id, { state: 'off', at: Date.now() })
  }

  // Syncs run one behind the other: endpoints, onSaved and the interval can all
  // fire while a sync is still starting an adapter, and they must see its
  // reserved slots rather than start a second adapter.
  let syncing = Promise.resolve()
  const sync = ({ retryRecovery = false, retryRecoveryId } = {}) => {
    if (stopped) return Promise.resolve()
    const run = syncing.then(async () => {
      if (stopped) return
      const conns = connections()
      for (const conn of Object.values(conns)) {
        const wants = stopped !== true && !removingConnections.has(conn.id) && !swappingConnections.has(conn.id) && adapters[conn.platform] !== undefined && conn.enabled !== false
          && rt.readOnly() === undefined && hasSecrets(conn)
        if (wants && !runners.has(conn.id)) {
          const allowRetry = retryRecovery === true || retryRecoveryId === conn.id
          if (!allowRetry && recoveryAwaitingRetry.has(conn.id)) continue
          await start(conn, { retryRecovery: allowRetry })
        } else if (!wants && runners.has(conn.id)) await stop(conn.id)
      }
      for (const id of [...runners.keys()]) if (conns[id] === undefined) await stop(id)
      for (const id of [...statuses.keys()]) if (conns[id] === undefined) { statuses.delete(id); sendStatuses.delete(id) }
      for (const conn of Object.values(conns)) {
        if (conn.enabled === false || !runners.has(conn.id)) {
          if (statuses.get(conn.id)?.state !== 'error') setStatus(conn.id, { state: 'off', at: Date.now() })
        }
      }
      await diffCards()
    })
    syncing = run.catch(() => {})
    return trackOutbound(run)
  }

  let stopped = false

  // ---------------------------------------------------------------- endpoints
  const secretName = (conn, key) => `IM_${conn.platform.toUpperCase()}_${conn.id.slice(3, 9).toUpperCase()}_${secretField(key)}`
  const cleanFields = (platform, fields, base = {}) => {
    const given = fields !== null && typeof fields === 'object' ? fields : {}
    const out = {}
    for (const field of platform.fields) {
      const value = given[field.key]
      if (field.options !== undefined) {
        out[field.key] = field.options.some(([id]) => id === value) ? value
          : (value === undefined && base[field.key] !== undefined ? base[field.key] : field.options[0][0])
      } else if (typeof value === 'string' && value.trim() !== '') {
        out[field.key] = value.trim()
      } else if (!field.secret) {
        if (value !== undefined && typeof value !== 'string') throw new Error(`${field.label} must be text`)
        out[field.key] = value === undefined && base[field.key] !== undefined ? base[field.key] : ''
      }
      // Missing secret fields are allowed only on update, where the saved one stays.
    }
    return out
  }

  const saveSecrets = async (conn, platform, fields, { durable = false } = {}) => {
    for (const field of platform.fields) {
      if (!field.secret || fields[field.key] === undefined) continue
      const name = conn.secrets[field.key] ?? secretName(conn, field.key)
      // `durable` is an internal cross-store ordering flag of the swap, not
      // part of the user-facing secret-set payload: it only rides along when
      // the swap actually needs the barrier, so ordinary callers see the
      // exact same endpoint body as before.
      await rt.secretEndpoint('secret-set', {
        name,
        value: fields[field.key],
        purpose: `${platform.name} IM bot`,
        scope: [],
        ...(durable === true ? { durable: true } : {}),
      })
      conn.secrets[field.key] = name
    }
  }

  const viewOf = (conn) => ({
    id: conn.id,
    platform: conn.platform,
    account: conn.account ?? null,
    botId: conn.botId ?? null,
    settings: conn.settings ?? {},
    secrets: Object.keys(conn.secrets ?? {}),
    enabled: conn.enabled !== false,
    paired: conn.paired ?? [],
    requests: conn.requests ?? [],
    chats: Object.fromEntries(Object.entries(conn.chats ?? {}).map(([key, chat]) => [key, { ...chat }])),
    createdAt: conn.createdAt,
  })

  // Per-connection serialization for the endpoint operations that mutate a
  // connection across several awaits (account swap, removal). Two overlapping
  // calls on the same connection interleave their mutation steps — one swap's
  // stop/reset/mutate sequence torn apart by the other — so they run one
  // behind the other through this promise queue. The map never shrinks
  // (ids are never reused), so a finished tail stays as the chain head.
  const connectionOps = new Map()
  // The async-local operation context is what makes the per-connection mutex
  // re-entrant instead of deadlocking: updateConnection ends with a sync(),
  // and that sync's runner starts pass through the same gate. A nested pass
  // inside the same operation must run inline (the outer op already owns the
  // mutex), while every independent caller — a periodic reconcile, a manual
  // retry, a fresh endpoint — is serialized strictly behind the in-flight op.
  // A bare reentrancy counter cannot tell the two apart: an independent
  // concurrent caller would look exactly like a nested one, re-tearing the
  // very interleaving the mutex exists to prevent.
  const connOpContext = new AsyncLocalStorage()
  const serializedConnectionOp = (id, op) => {
    if (connOpContext.getStore()?.id === id) return op()
    const tail = connectionOps.get(id) ?? Promise.resolve()
    const run = tail.then(
      () => connOpContext.run({ id }, op),
      () => connOpContext.run({ id }, op),
    )
    connectionOps.set(id, run.catch(() => {}))
    return run
  }

  const updateConnection = async (body) => {
    const conn = connections()[String(body.id ?? '')]
    if (conn === undefined) throw new Error('No such IM bot')
    const platform = imPlatform(conn.platform)
    if (platform === undefined) throw new Error('No such platform')
    // Validate first, mutate never-yet: while the account swap is in flight
    // the connection must not half-turn into its new state, and a failed
    // cursor reset must leave exactly zero mutation behind — in memory or on
    // disk. The binding and enabled mutations are staged and only applied
    // together with everything else once the swap's durable point passed
    // (or immediately, when no swap is happening at all).
    let nextBotId
    if (body.botId !== undefined) {
      const bot = rt.botOf(String(body.botId))
      if (bot === undefined) throw new Error('Choose a Bot first')
      nextBotId = bot.id
    }
    const nextEnabled = body.enabled !== undefined ? body.enabled === true : undefined
    let mutationsStaged = false
    const applyStagedMutations = () => {
      if (mutationsStaged) return
      mutationsStaged = true
      if (nextBotId !== undefined && nextBotId !== conn.botId) {
        if (typeof conn.botId === 'string' && conn.botId !== '') {
          const past = Array.isArray(conn.pastBotIds) ? conn.pastBotIds : (conn.pastBotIds = [])
          const idx = past.indexOf(conn.botId)
          if (idx !== -1) past.splice(idx, 1)
          past.push(conn.botId)
          while (past.length > 16) past.shift()
        }
        conn.botId = nextBotId
      }
      if (nextEnabled !== undefined) conn.enabled = nextEnabled
    }
    let swapCompletedDurably = false
    if (body.fields !== undefined) {
      const fields = cleanFields(platform, body.fields, conn.settings)
      // Any unmatched `pendingAccountSwap` — whether alone or alongside an older
      // `pendingCursorReset` — means a prior swap crashed inside its credential
      // window, so stored secrets cannot be trusted as a coherent set. Before
      // branching into swap or same-account update, require EVERY secret field
      // of the platform to be re-provided before touching credentials or lifting
      // the fence; non-secret-only edits keep the fence and markers intact.
      const hasUnverifiableCredentialWindow = conn.pendingAccountSwap !== undefined
        && !(conn.pendingCursorReset === true && swapMarkerMatches(conn, conn.pendingAccountSwap))
      const allSecretsProvided = platform.fields.filter(f => f.secret).every(f => fields[f.key] !== undefined)
      const anySecretProvided = platform.fields.some(f => f.secret && fields[f.key] !== undefined)
      if (hasUnverifiableCredentialWindow && !allSecretsProvided) {
        if (anySecretProvided) {
          throw new Error('an interrupted account swap left the credentials in an unverifiable state; re-enter all credentials in Settings → IM')
        }
        for (const field of platform.fields) {
          if (!field.secret && fields[field.key] !== undefined) conn.settings[field.key] = fields[field.key]
        }
      } else {
        const env = await envFor(conn)
        const check = { ...fields }
        for (const field of platform.fields) {
          if (field.secret && check[field.key] === undefined) check[field.key] = rt.secretValue(conn.secrets[field.key])
        }
        // The bot account behind the credentials can change without the
        // connection id changing (a pasted token for a different Telegram bot):
        // the persisted update offset of the OLD account must never ack the new
        // account's backlog, or the new bot's first messages are confirmed
        // without ever being delivered.
        const secretSwapped = platform.fields.some(field => field.secret
          && typeof fields[field.key] === 'string'
          && fields[field.key] !== rt.secretValue(conn.secrets[field.key]))
        const previousAccountId = conn.account?.id
        const { account } = await checkAccount(platform, check, env)
        const accountSwapped = previousAccountId !== undefined && account?.id !== undefined && account.id !== previousAccountId
        if (secretSwapped || accountSwapped) {
        // NOTHING may mutate before the old runner is dead and the reset is
        // durable. While secrets/conn.account are being updated, a callback
        // of the old runner reading the fresh connection object would key its
        // receipts and dedupe entries with the NEW account id — the new
        // account's own same-id messages would then dedupe against them and
        // be dropped. `stop` revokes the runner's callbacks and runtime
        // writes synchronously (adapterAlive goes false), so it must happen
        // FIRST, before a single field of the connection or its secrets
        // changes. `swappingConnections` keeps any sync triggered inside the
        // mutation (secret writes save state) from booting a replacement
        // runner off the half-mutated connection.
        swappingConnections.add(conn.id)
        try {
          try {
            if (runners.has(conn.id)) await stop(conn.id)
          } catch (error) {
            rt.warn('ds-bot: im runner for %s could not be stopped for the new account: %s', conn.id, error)
          }
          // CREDENTIALS BEFORE STATE: every piece of connection state the swap
          // owns — the account, its epoch, the polling cursor — may only be
          // committed after the new credentials are stored, and any failure
          // anywhere rolls the whole swap back to zero mutation. The order
          // matters: if the cursor reset landed first and the secret write
          // then failed, the old account's cursor would already be gone while
          // its credentials are still in place — a half-swapped connection
          // either re-reads the old account's entire backlog or, worse,
          // silently acks the new account's backlog on the old state.
          //
          // Capture everything the rollback needs BEFORE the first mutation.
          const previousSecrets = { ...conn.secrets }
          const previousSecretValues = new Map() // secret name → prior value (undefined: did not exist)
          const rollbackSecrets = async () => {
            // Best-effort restore of every overwritten or newly created secret,
            // in reverse order. This only ever runs after the swap's own writes
            // already failed, so a rollback failure is logged, not thrown — the
            // original error must reach the caller either way. Returns true only
            // when EVERY secret is provably back at its pre-swap value: a single
            // failed restore leaves the credential store in the exact mixed
            // state the interrupted-swap gate exists for, so the caller must
            // keep the intent marker instead of lifting it.
            let complete = true
            for (const field of platform.fields) {
              if (!field.secret || fields[field.key] === undefined) continue
              const name = conn.secrets[field.key] ?? secretName(conn, field.key)
              const prior = previousSecretValues.get(name)
              try {
                // The rollback writes are durability-barriered exactly like the
                // forward writes: the interrupted-swap intent may only clear
                // behind a rollback whose rename is proven durable, or a power
                // loss can keep the intent cleared while the credentials on
                // disk are the mixed state the gate exists to fence.
                // `ensureAbsent: true` is load-bearing for the deletion: the
                // forward write that created the key can have published it to
                // disk and then failed its own durability barrier, which
                // already rolled the key back out of memory. A plain delete
                // would die on 'No such key' and leave the disk copy behind
                // forever — the intent marker could never clear, and the
                // connection would stay fenced even after the filesystem
                // recovered. The durable absence proof overwrites the disk
                // copy with a map that does not carry the key, whatever the
                // memory state was when the rollback started.
                if (prior === undefined) await rt.secretEndpoint('secret-delete', { name, durable: true, ensureAbsent: true })
                else await rt.secretEndpoint('secret-set', { name, value: prior, purpose: `${platform.name} IM bot`, scope: [], durable: true })
              } catch (error) {
                complete = false
                rt.warn('ds-bot: im secret %s could not be rolled back after the failed account swap: %s', name, error)
              }
            }
            conn.secrets = { ...previousSecrets }
            return complete
          }
          // The swap is a two-phase commit across three stores that can each
          // fail independently: the credential store, the connection record
          // (`rt.save`) and the runtime cursor file. A single all-or-nothing
          // mutation cannot exist across them, so the commit protocol persists
          // its INTENT first and lets the runner-start gate close every
          // interruption window instead of trusting the happy path:
          //
          //   1. `pendingAccountSwap` lands durably BEFORE the first mutation.
          //      A crash anywhere before the account commit is then provable
          //      after a restart — polling in that window would mix accounts.
          //   2. The new credentials are written. A failure still leaves zero
          //      mutation: nothing else exists yet and the intent marker goes
          //      back out.
          //   3. The new account, its epoch, the cleared dedupe evidence and
          //      the `pendingCursorReset` marker commit in ONE durable save.
          //      A failure here rolls memory, credentials and the marker back
          //      to the exact pre-swap state: disk never carried any of it
          //      because the save itself is the only commit point.
          //   4. Only then does the cursor reset touch the runtime file, and
          //      the markers drop once it is durable.
          //
          // Whatever survives a crash, `recoverInterruptedSwap` in start()
          // never lets a runner poll one account's cursor with another
          // account's credentials.
          const preExistingIntent = conn.pendingAccountSwap !== undefined ? { ...conn.pendingAccountSwap } : undefined
          // The intent marker may only leave memory AND disk when the rollback
          // is COMPLETE AND there was no pre-existing interrupted-swap gate
          // before this attempt. When a prior gate existed, rolling this failed
          // attempt back restores that pre-existing gate transactionally rather
          // than deleting it — otherwise a second failed swap whose own secrets
          // rolled back would drop the first swap's unverifiable-credential fence.
          const clearSwapIntent = async ({ rollbackComplete, intentSnapshot } = {}) => {
            if (rollbackComplete === true) {
              const restoreTarget = preExistingIntent !== undefined ? { ...preExistingIntent } : undefined
              let committed = false
              try {
                await rt.save({
                  required: true,
                  stage: () => {
                    const hadIntent = Object.hasOwn(conn, 'pendingAccountSwap')
                    const prev = conn.pendingAccountSwap
                    if (restoreTarget !== undefined) conn.pendingAccountSwap = { ...restoreTarget }
                    else delete conn.pendingAccountSwap
                    return () => {
                      if (hadIntent) conn.pendingAccountSwap = prev
                      else delete conn.pendingAccountSwap
                    }
                  },
                  commit: () => {
                    committed = true
                    if (restoreTarget !== undefined) conn.pendingAccountSwap = { ...restoreTarget }
                    else delete conn.pendingAccountSwap
                  },
                  syncRename: true,
                  requireDurable: true,
                })
                if (committed) return
              } catch (error) {
                if (error?.published === true) {
                  // The rolled-back marker state is published on disk and
                  // committed in memory, only its directory fsync failed: keep
                  // polling parked until a retry proves durability instead of
                  // diverging memory back to the rolled-back intent.
                  pendingDurableStateSwaps.add(conn.id)
                  recoveryAwaitingRetry.add(conn.id)
                  fenceSwap(conn, `the rolled-back account swap could not be proven durable: ${String(error?.cause?.message ?? error?.message ?? error).slice(0, 160)}`)
                  return
                }
                rt.warn('ds-bot: im connection %s could not update the interrupted-swap marker after rollback: %s', conn.id, error)
              }
            } else {
              rt.warn('ds-bot: im connection %s keeps the interrupted-swap gate: the credential rollback did not fully complete, so the stored credentials cannot be verified', conn.id)
            }
            // The gate stays: keep the intent marker in memory and on disk so no
            // runner ever starts off the unverifiable credential state in this
            // process or after a restart.
            if (intentSnapshot !== undefined) conn.pendingAccountSwap = { ...intentSnapshot }
          }
          // Phase 1 — the intent marker, committed transactionally so a queued
          // ordinary `rt.save()` during a failing Phase 1 never persists the
          // new intent over a pre-existing gate (or onto a clean connection).
          // `requireDurable` turns this save into the one true barrier of the
          // swap: the intent must be proven flushed to the state directory
          // BEFORE the first credential byte changes. Without that ordering a
          // power loss after the credential write can come back to old account
          // + old cursor + NEW credentials with no marker left to fence
          // polling — the exact account mix every gate exists to prevent.
          const intentSnapshot = {
            account: account?.id !== undefined ? String(account.id) : null,
            accountEpoch: (Number.isSafeInteger(conn.accountEpoch) ? conn.accountEpoch : 0) + 1,
            at: Date.now(),
          }
          let phase1Committed = false
          try {
            await rt.save({
              required: true,
              stage: () => {
                const hadIntent = Object.hasOwn(conn, 'pendingAccountSwap')
                const prev = conn.pendingAccountSwap
                conn.pendingAccountSwap = { ...intentSnapshot }
                return () => {
                  if (hadIntent) conn.pendingAccountSwap = prev
                  else delete conn.pendingAccountSwap
                }
              },
              commit: () => {
                phase1Committed = true
                conn.pendingAccountSwap = { ...intentSnapshot }
              },
              syncRename: true,
              requireDurable: true,
            })
            if (!phase1Committed) {
              throw new Error('account swap intent did not execute its transaction commit')
            }
          } catch (error) {
            if (error?.published === true) {
              // The intent marker IS committed — in memory and atomically on
              // disk — only its durability could not be proven. Rolling it
              // back would diverge memory from disk into exactly the liar
              // state the transactional contract forbids, so the marker stays
              // and gates polling; the swap simply aborts before a single
              // credential byte was touched. Retrying im-update re-runs the
              // whole protocol with the pre-existing intent handled, and the
              // rollback path of a later failure restores that intent
              // transactionally.
              rt.warn('ds-bot: im connection %s: the account swap is aborted before touching credentials: the swap intent is saved but could not be proven durable (%s); retry the update', conn.id, error?.cause ?? error)
              throw error
            }
            if (preExistingIntent !== undefined) conn.pendingAccountSwap = { ...preExistingIntent }
            else delete conn.pendingAccountSwap
            throw error
          }
          // Phase 2 — the new credentials, with the old values captured for
          // the rollback BEFORE the first write. A failure anywhere in here
          // still leaves zero committed mutation: the intent marker and the
          // in-memory secret names go back out. Every credential write is a
          // durability barrier of its own (`durable: true`): the swap must not
          // proceed to the Phase-3 account commit behind a credential rename
          // that only LOOKS durable — a power loss could otherwise keep the
          // committed state.json while losing the credentials rename, the
          // "new account, old credentials" mix every gate exists to prevent.
          // An EDURABILITY failure here is a barrier failure like any other:
          // the rollback rewrites the old credentials (itself durability-
          // barriered) and the intent marker only clears behind that proof.
          try {
            for (const field of platform.fields) {
              if (!field.secret || fields[field.key] === undefined) continue
              const name = conn.secrets[field.key] ?? secretName(conn, field.key)
              if (!previousSecretValues.has(name)) previousSecretValues.set(name, rt.secretValue(name))
            }
            await saveSecrets(conn, platform, fields, { durable: true })
          } catch (error) {
            conn.secrets = { ...previousSecrets }
            const rollbackComplete = await rollbackSecrets()
            await clearSwapIntent({ rollbackComplete, intentSnapshot })
            throw error
          }
          // Phase 3 — the one durable point of the swap, committed through
          // store.js's transactional stage/commit/syncRename contract with
          // strictly field-scoped staging and rollback: only swap-owned fields
          // are touched, so concurrent updates to unrelated connection fields
          // (such as `im-unpair`, `paired`, or `chats`) are never overwritten.
          const nextEpoch = (Number.isSafeInteger(conn.accountEpoch) ? conn.accountEpoch : 0) + 1
          const applyPhase3Fields = () => {
            const hadAccountEpoch = Object.hasOwn(conn, 'accountEpoch')
            const prevAccountEpoch = conn.accountEpoch
            const hadAccount = Object.hasOwn(conn, 'account')
            const prevAccount = conn.account
            const hadPendingCursorReset = Object.hasOwn(conn, 'pendingCursorReset')
            const prevPendingCursorReset = conn.pendingCursorReset
            const hadSeenInbound = Object.hasOwn(conn, 'seenInbound')
            const prevSeenInbound = conn.seenInbound
            const hadBotId = Object.hasOwn(conn, 'botId')
            const prevBotId = conn.botId
            const hadPastBotIds = Object.hasOwn(conn, 'pastBotIds')
            const prevPastBotIds = Array.isArray(conn.pastBotIds) ? [...conn.pastBotIds] : conn.pastBotIds
            const hadEnabled = Object.hasOwn(conn, 'enabled')
            const prevEnabled = conn.enabled
            const prevSettings = []
            for (const field of platform.fields) {
              if (!field.secret && fields[field.key] !== undefined) {
                prevSettings.push({ key: field.key, had: Object.hasOwn(conn.settings, field.key), value: conn.settings[field.key] })
              }
            }
            conn.accountEpoch = nextEpoch
            conn.account = account
            conn.pendingCursorReset = true
            for (const field of platform.fields) {
              if (!field.secret && fields[field.key] !== undefined) conn.settings[field.key] = fields[field.key]
            }
            conn.seenInbound = []
            mutationsStaged = false
            applyStagedMutations()
            return () => {
              if (hadAccountEpoch) conn.accountEpoch = prevAccountEpoch
              else delete conn.accountEpoch
              if (hadAccount) conn.account = prevAccount
              else delete conn.account
              if (hadPendingCursorReset) conn.pendingCursorReset = prevPendingCursorReset
              else delete conn.pendingCursorReset
              if (hadSeenInbound) conn.seenInbound = prevSeenInbound
              else delete conn.seenInbound
              if (hadBotId) conn.botId = prevBotId
              else delete conn.botId
              if (hadPastBotIds) conn.pastBotIds = prevPastBotIds
              else delete conn.pastBotIds
              if (hadEnabled) conn.enabled = prevEnabled
              else delete conn.enabled
              for (const item of prevSettings) {
                if (item.had) conn.settings[item.key] = item.value
                else delete conn.settings[item.key]
              }
              mutationsStaged = false
            }
          }
          let phase3Committed = false
          try {
            await rt.save({
              required: true,
              stage: () => applyPhase3Fields(),
              commit: () => {
                phase3Committed = true
                applyPhase3Fields()
                for (const key of seenInboundIds) if (key.startsWith(`${conn.id}:`)) seenInboundIds.delete(key)
                for (const key of seenActionIds) if (key.startsWith(`${conn.id}:`)) seenActionIds.delete(key)
              },
              syncRename: true,
              requireDurable: true,
            })
            if (!phase3Committed) {
              throw new Error('account swap commit did not execute its transaction commit')
            }
          } catch (error) {
            if (error?.published === true) {
              // Phase 3 already published state.json atomically and ran commit()
              // in memory (new account + pendingCursorReset + matching intent):
              // NEVER roll back credentials (which would mix the committed new
              // account with old credentials). Keep polling fenced until a retry
              // completes the cursor reset and proves state.json durable.
              recoveryAwaitingRetry.add(conn.id)
              fenceSwap(conn, `the account swap committed on disk but could not be proven durable (${String(error?.cause?.message ?? error?.message ?? error).slice(0, 160)}); polling stays parked until a retry confirms it`)
              throw error
            }
            // The commit never landed: stage rollback already restored only
            // swap-owned fields without touching concurrent updates to other
            // fields (like `paired` or `chats`). Restore only `conn.secrets`
            // while keeping `pendingAccountSwap` in memory until secret rollback
            // completes.
            conn.secrets = { ...previousSecrets }
            conn.pendingAccountSwap = { ...intentSnapshot }
            const rollbackComplete = await rollbackSecrets()
            await clearSwapIntent({ rollbackComplete, intentSnapshot })
            throw error
          }
          // Phase 4 — the reset itself. The connection is already committed,
          // so a failure here can no longer roll the swap back: the dedupe
          // evidence of the old account is durably gone. Instead the state is
          // consistent-but-incomplete — credentials, account and markers all
          // agree, only the old cursor still sits in the runtime file — and
          // the persisted `pendingCursorReset` keeps every runner parked until
          // the reset lands, here or in the recovery gate after a restart.
          try {
            await clearSwapCursor(conn.id)
          } catch (error) {
            recoveryAwaitingRetry.add(conn.id)
            fenceSwap(conn, `is committed to its new account but the cursor reset failed (${String(error?.message ?? error).slice(0, 160)}); polling stays parked until it lands`)
            throw error
          }
          // The reset is durable: the markers leave memory and disk together
          // via a strictly durable transactional save so polling never resumes
          // before the state directory fsync is proven.
          let phase4Committed = false
          try {
            await rt.save({
              required: true,
              stage: () => {
                const hadReset = Object.hasOwn(conn, 'pendingCursorReset')
                const prevReset = conn.pendingCursorReset
                const hadIntent = Object.hasOwn(conn, 'pendingAccountSwap')
                const prevIntent = conn.pendingAccountSwap
                delete conn.pendingCursorReset
                delete conn.pendingAccountSwap
                return () => {
                  if (hadReset) conn.pendingCursorReset = prevReset
                  else delete conn.pendingCursorReset
                  if (hadIntent) conn.pendingAccountSwap = prevIntent
                  else delete conn.pendingAccountSwap
                }
              },
              commit: () => {
                phase4Committed = true
                delete conn.pendingCursorReset
                delete conn.pendingAccountSwap
              },
              syncRename: true,
              requireDurable: true,
            })
            if (!phase4Committed) {
              throw new Error('account swap completion did not execute its transaction commit')
            }
            swapCompletedDurably = true
          } catch (error) {
            if (error?.published === true) pendingDurableStateSwaps.add(conn.id)
            recoveryAwaitingRetry.add(conn.id)
            fenceSwap(conn, `the account swap completion could not be proven durable (${String(error?.cause?.message ?? error?.message ?? error).slice(0, 160)}); polling stays parked until a retry confirms it`)
            throw error
          }
        } finally {
          swappingConnections.delete(conn.id)
        }
      } else if (fencedSwaps.has(conn.id) || pendingDurableStateSwaps.has(conn.id) || conn.pendingCursorReset === true || conn.pendingAccountSwap !== undefined) {
        // Re-verifying the same credentials while fenced or awaiting durable
        // completion (all secrets already verified present when in an
        // unverifiable credential window): keep the swap durability contract
        // strict before lifting any fence.
        swappingConnections.add(conn.id)
        try {
          await saveSecrets(conn, platform, fields, { durable: true })
          if (conn.pendingCursorReset === true) {
            try {
              await clearSwapCursor(conn.id)
            } catch (error) {
              recoveryAwaitingRetry.add(conn.id)
              fenceSwap(conn, `the account swap's cursor reset could not be persisted: ${String(error?.message ?? error).slice(0, 160)}`)
              throw error
            }
          }
          let fencedCommit = false
          const applyFencedFields = () => {
            const hadAccount = Object.hasOwn(conn, 'account')
            const prevAccount = conn.account
            const hadReset = Object.hasOwn(conn, 'pendingCursorReset')
            const prevReset = conn.pendingCursorReset
            const hadIntent = Object.hasOwn(conn, 'pendingAccountSwap')
            const prevIntent = conn.pendingAccountSwap
            const hadBotId = Object.hasOwn(conn, 'botId')
            const prevBotId = conn.botId
            const hadPastBotIds = Object.hasOwn(conn, 'pastBotIds')
            const prevPastBotIds = Array.isArray(conn.pastBotIds) ? [...conn.pastBotIds] : conn.pastBotIds
            const hadEnabled = Object.hasOwn(conn, 'enabled')
            const prevEnabled = conn.enabled
            const prevSettings = []
            for (const field of platform.fields) {
              if (!field.secret && fields[field.key] !== undefined) {
                prevSettings.push({ key: field.key, had: Object.hasOwn(conn.settings, field.key), value: conn.settings[field.key] })
              }
            }
            conn.account = account
            delete conn.pendingCursorReset
            delete conn.pendingAccountSwap
            for (const field of platform.fields) {
              if (!field.secret && fields[field.key] !== undefined) conn.settings[field.key] = fields[field.key]
            }
            mutationsStaged = false
            applyStagedMutations()
            return () => {
              if (hadAccount) conn.account = prevAccount
              else delete conn.account
              if (hadReset) conn.pendingCursorReset = prevReset
              else delete conn.pendingCursorReset
              if (hadIntent) conn.pendingAccountSwap = prevIntent
              else delete conn.pendingAccountSwap
              if (hadBotId) conn.botId = prevBotId
              else delete conn.botId
              if (hadPastBotIds) conn.pastBotIds = prevPastBotIds
              else delete conn.pastBotIds
              if (hadEnabled) conn.enabled = prevEnabled
              else delete conn.enabled
              for (const item of prevSettings) {
                if (item.had) conn.settings[item.key] = item.value
                else delete conn.settings[item.key]
              }
              mutationsStaged = false
            }
          }
          try {
            await rt.save({
              required: true,
              stage: () => applyFencedFields(),
              commit: () => {
                fencedCommit = true
                applyFencedFields()
              },
              syncRename: true,
              requireDurable: true,
            })
            if (!fencedCommit) {
              throw new Error('fenced account update did not execute its transaction commit')
            }
            swapCompletedDurably = true
          } catch (error) {
            if (error?.published === true) pendingDurableStateSwaps.add(conn.id)
            recoveryAwaitingRetry.add(conn.id)
            fenceSwap(conn, `the account update could not be proven durable (${String(error?.cause?.message ?? error?.message ?? error).slice(0, 160)}); polling stays parked until a retry confirms it`)
            throw error
          }
        } finally {
          swappingConnections.delete(conn.id)
        }
      } else {
        conn.account = account
        await saveSecrets(conn, platform, fields)
        for (const field of platform.fields) {
          if (!field.secret && fields[field.key] !== undefined) conn.settings[field.key] = fields[field.key]
        }
      }
      }
    }
    if (swapCompletedDurably) {
      // Every durability barrier of the swap (or fenced recovery) succeeded:
      // lift the fence so sync() may resume polling safely.
      pendingDurableStateSwaps.delete(conn.id)
      recoveryAwaitingRetry.delete(conn.id)
      fencedSwaps.delete(conn.id)
      swapErrorReported.delete(conn.id)
    } else {
      applyStagedMutations()
      await rt.save()
    }
    if (runners.has(conn.id)) await stop(conn.id)
    return conn
  }

  const removeConnection = async (body) => {
    const id = String(body.id ?? '')
    const conn = connections()[id]
    if (conn === undefined) throw new Error('No such IM bot')
    // Revoke the connection's run eligibility synchronously, before the first
    // await: a sync() that fires while secrets are being deleted must not
    // restart the runner and receive messages against a half-removed connection.
    removingConnections.add(id)
    try {
      await stop(id)
      for (const name of Object.values(conn.secrets ?? {})) {
        await rt.secretEndpoint('secret-delete', { name }).catch(() => {})
      }
      delete connections()[id]
    } catch (error) {
      // Removal never got to deleting the connection: it is still fully present,
      // so it must be allowed to run again.
      if (connections()[id] !== undefined) removingConnections.delete(id)
      throw error
    }
    failedSends.delete(id)
    sendStatuses.delete(id)
    pendingDurableStateSwaps.delete(id)
    recoveryAwaitingRetry.delete(id)
    fencedSwaps.delete(id)
    swapErrorReported.delete(id)
    for (const entry of pendingSends.get(id)?.values() ?? []) entry.resolve()
    pendingSends.delete(id)
    // Settle the runtime file before it goes away: a load still in flight must
    // finish, the debounced save is cancelled, and whatever write is already
    // queued has to land (or be skipped) before `rm` — otherwise the file a
    // removed connection wrote last resurrects on disk after its deletion.
    while (runtimeLoads.has(id)) await runtimeLoads.get(id).catch(() => {})
    const held = runtimes.get(id)
    if (held !== undefined) {
      if (held.timer !== undefined) {
        clearTimeout(held.timer)
        held.timer = undefined
      }
      runtimes.delete(id)
      // Test-only hook: the durability tests need to know the removal has
      // actually REACHED the write-drain wait — not merely started — before
      // releasing a parked in-flight write, or the overlap the test means to
      // prove is a fixed-delay race instead. Production never sets it.
      rt.imRemoveDrainProbe?.(id)
      for (;;) {
        const pending = held.write
        if (pending === undefined) break
        await pending.catch(() => {})
        if (held.write === pending) break
      }
    }
    await rm(join(imDir, `${id}.json`), { force: true }).catch(() => {})
    await rt.save()
    return true
  }

  const endpoints = {
    async 'im-add'(body) {
      const platform = imPlatform(String(body.platform ?? ''))
      if (platform === undefined || adapters[platform.id] === undefined) throw new Error('This platform is not available yet')
      const bot = rt.botOf(String(body.botId ?? ''))
      if (bot === undefined) throw new Error('Choose a Bot first')
      if (platform.login === 'qr') throw new Error('This platform signs in by scanning a code; not available yet')
      const fields = cleanFields(platform, body.fields)
      for (const field of platform.fields) {
        if (!field.options && (fields[field.key] === undefined || String(fields[field.key]).trim() === '')) throw new Error(`${field.label} is required`)
      }
      const env = await envFor({ id: 'im_check', platform: platform.id, settings: fields, secrets: {} }, { get: () => ({}), set: () => {} })
      const { account } = await checkAccount(platform, fields, env)
      const conn = {
        id: `im_${randomBytes(4).toString('hex')}`,
        platform: platform.id,
        account,
        botId: bot.id,
        settings: Object.fromEntries(platform.fields.filter(field => !field.secret).map(field => [field.key, fields[field.key]])),
        secrets: {},
        enabled: true,
        paired: [],
        requests: [],
        chats: {},
        createdAt: Date.now(),
      }
      await saveSecrets(conn, platform, fields)
      connections()[conn.id] = conn
      await rt.save()
      await sync()
      return viewOf(conn)
    },
    async 'im-update'(body) {
      // Two updates (or an update racing a removal) on the SAME connection
      // must never overlap: the account swap is a multi-step mutation of
      // secrets, binding and cursor, and an interleaved second pass would
      // stop the first pass's fresh runner or let one swap's cursor reset
      // land inside the other's epoch migration. Operations on DIFFERENT
      // connections stay fully parallel — the mutex is per connection id.
      // `sync()` runs strictly AFTER releasing the per-connection lock so a
      // concurrent `im-retry` (which queues on `syncing` then enters
      // `recoverInterruptedSwap` -> `serializedConnectionOp`) can never AB-BA
      // deadlock with `im-update`.
      const id = String(body.id ?? '')
      const updated = await serializedConnectionOp(id, () => updateConnection(body))
      await sync({ retryRecoveryId: id })
      return viewOf(connections()[id] ?? updated)
    },
    async 'im-remove'(body) {
      // Serialized against im-update on the same connection for exactly the
      // same reason: a removal must never tear the connection down underneath
      // a half-finished account swap, and a swap must never start against a
      // connection whose removal is already in flight.
      return serializedConnectionOp(String(body.id ?? ''), () => removeConnection(body))
    },
    async 'im-pair'(body) {
      const conn = connections()[String(body.id ?? '')]
      if (conn === undefined) throw new Error('No such IM bot')
      const at = (conn.requests ?? []).findIndex(entry => entry.id === String(body.senderId ?? ''))
      if (at === -1) throw new Error('This request is gone')
      const [request] = conn.requests.splice(at, 1)
      if (body.allow === true) {
        conn.paired = [...(conn.paired ?? []), { id: request.id, name: request.name, at: Date.now() }]
        conn.chats ??= {}
        const title = request.chatKind === 'group' ? (request.chatTitle ?? '') : request.name
        conn.chats[request.chatKey] ??= { kind: request.chatKind, title, at: Date.now() }
        await rt.save()
        const chat = conn.chats[request.chatKey]
        const target = resolveTarget(conn, chat)
        const name = target === undefined ? undefined : targetName(conn, target)
        await sendTo(conn, request.chatKey, { key: request.chatKey, kind: request.chatKind, title: chat.title },
          name === undefined ? text(request.chatKind === 'group' ? 'unboundGroup' : 'unbound') : text('connected', { target: name }))
      } else {
        await rt.save()
      }
      return true
    },
    async 'im-unpair'(body) {
      const conn = connections()[String(body.id ?? '')]
      if (conn === undefined) throw new Error('No such IM bot')
      conn.paired = (conn.paired ?? []).filter(entry => entry.id !== String(body.senderId ?? ''))
      await rt.save()
      return true
    },
    async 'im-chat'(body) {
      const conn = connections()[String(body.id ?? '')]
      if (conn === undefined) throw new Error('No such IM bot')
      const chat = conn.chats?.[String(body.chatKey ?? '')]
      if (chat === undefined) throw new Error('No such chat')
      const rememberPastTarget = (prevTarget) => {
        const prevRef = prevTarget?.botId ?? prevTarget?.roomId
        if (typeof prevRef !== 'string' || prevRef === '') return
        const past = Array.isArray(chat.pastTargets) ? chat.pastTargets : (chat.pastTargets = [])
        const idx = past.indexOf(prevRef)
        if (idx !== -1) past.splice(idx, 1)
        past.push(prevRef)
        while (past.length > 16) past.shift()
      }
      if (body.remove === true) {
        const chatKey = String(body.chatKey ?? '')
        // The removed chat's routing history must survive the removal itself:
        // a card answer or message redelivered AFTER the record went away can
        // only be judged against the sessions this chat pointed at when it was
        // first delivered. Without these refs a group chat — which has no
        // default-Bot fallback at all — scans nothing, reads 'absent' and acks
        // the cursor past an answer whose durability was never proven.
        const removedTarget = resolveTarget(conn, chat)
        const currentRemovedRef = removedTarget?.botId ?? removedTarget?.roomId
        const removedRefs = [
          currentRemovedRef,
          ...(Array.isArray(chat.pastTargets) ? chat.pastTargets : []),
        ].filter(ref => typeof ref === 'string' && ref !== '')
        const removed = Array.isArray(conn.removedChatTargets)
          ? conn.removedChatTargets
          : (removedRefs.length > 0 ? (conn.removedChatTargets = []) : undefined)
        if (removed !== undefined) {
          // Always demote earlier `current: true` entries for this chat even when
          // the latest removal is unbound (no `removedRefs`), and enforce the
          // 16-entry per-chat cap unconditionally.
          for (const item of removed) {
            if (item?.chatKey === chatKey && item?.kind === chat.kind && item?.current === true) {
              delete item.current
            }
          }
          const dedupedRefs = [...new Set(removedRefs)]
          dedupedRefs.forEach((ref) => {
            const isCurrent = typeof currentRemovedRef === 'string' && currentRemovedRef !== '' && ref === currentRemovedRef
            const entry = { chatKey, kind: chat.kind, target: ref, ...(isCurrent ? { current: true } : {}) }
            const at = removed.findIndex(item => item?.chatKey === chatKey && item?.target === ref && item?.kind === chat.kind)
            if (at !== -1) removed.splice(at, 1)
            removed.push(entry)
          })
          // The history is capped PER CHAT, not globally: a shared cap lets
          // one chat's removals evict every other chat's removal records and
          // silently strands their receipt scans. Within one chat the oldest
          // unprotected entries go first; the current target of the latest
          // removal survives every trim.
          const mine = () => removed.filter(item => item?.chatKey === chatKey && item?.kind === chat.kind).length
          while (mine() > 16) {
            const at = removed.findIndex(item => item?.chatKey === chatKey && item?.kind === chat.kind && item?.current !== true)
            if (at === -1) break
            removed.splice(at, 1)
          }
        }
        delete conn.chats[chatKey]
        // The messages kept for quoting belong to that chat only.
        const data = await dataOf(conn.id)
        if (data.sent[chatKey] !== undefined) {
          delete data.sent[chatKey]
          scheduleWrite(conn.id)
        }
      } else if (body.target === null) {
        rememberPastTarget(resolveTarget(conn, chat))
        delete chat.target
      } else if (body.target !== undefined) {
        const target = body.target
        if (target.botId !== undefined && rt.botOf(target.botId) === undefined) throw new Error('Choose a Bot or a group')
        if (target.roomId !== undefined && rt.roomOf(target.roomId) === undefined) throw new Error('Choose a Bot or a group')
        const nextTarget = target.botId !== undefined ? { botId: String(target.botId) } : { roomId: String(target.roomId) }
        const prevTarget = resolveTarget(conn, chat)
        if ((prevTarget?.botId ?? prevTarget?.roomId) !== (nextTarget.botId ?? nextTarget.roomId)) {
          rememberPastTarget(prevTarget)
        }
        chat.target = nextTarget
      }
      await rt.save()
      return true
    },
    async 'im-retry'(body) {
      const conn = connections()[String(body.id ?? '')]
      if (conn === undefined) throw new Error('No such IM bot')
      if (statuses.get(conn.id)?.state !== 'ready') {
        if (runners.has(conn.id)) await stop(conn.id)
        await sync({ retryRecoveryId: conn.id })
      }
      if (!runners.has(conn.id)) return true
      const chats = failedSends.get(conn.id)
      failedSends.delete(conn.id)
      const runner = runners.get(conn.id)
      for (const [chatKey, pending] of pendingSends.get(conn.id) ?? []) {
        pending.firstRetained = undefined
        pending.waiter = { conn, runner }
        setSendStatus(conn.id, chatKey, { state: 'retrying' })
      }
      for (const [chatKey, jobs] of chats ?? []) {
        setSendStatus(conn.id, chatKey, { state: 'retrying' })
        for (const job of jobs) enqueue(conn, chatKey, job)
      }
      for (const [chatKey, queue] of runner?.queues ?? []) {
        if (queue.retry === undefined || queue.draining || queue.jobs.length === 0) continue
        clearSendRetry(queue)
        queue.jobs[0].attempts = 0
        setSendStatus(conn.id, chatKey, { state: 'retrying' })
        void drain(conn, chatKey)
      }
      return true
    },
    async 'im-login-start'(body) {
      const platform = imPlatform(String(body.platform ?? ''))
      const adapter = platform === undefined ? undefined : adapters[platform.id]
      if (platform === undefined || typeof adapter?.loginStart !== 'function') throw new Error('This platform has no QR login')
      const bot = rt.botOf(String(body.botId ?? ''))
      if (bot === undefined) throw new Error('Choose a Bot first')
      const env = await envFor({ id: 'im_login', platform: platform.id, settings: {}, secrets: {} }, { get: () => ({}), set: () => {} })
      const login = await adapter.loginStart(env)
      return { loginId: login.loginId, qr: login.qr, expiresAt: login.expiresAt, botId: bot.id }
    },
    async 'im-login-wait'(body) {
      const platform = imPlatform(String(body.platform ?? 'weixin'))
      const adapter = platform === undefined ? undefined : adapters[platform.id]
      if (platform === undefined || typeof adapter?.loginWait !== 'function') throw new Error('This platform has no QR login')
      const bot = rt.botOf(String(body.botId ?? ''))
      if (bot === undefined) throw new Error('Choose a Bot first')
      const env = await envFor({ id: 'im_login', platform: platform.id, settings: {}, secrets: {} }, { get: () => ({}), set: () => {} })
      const login = await adapter.loginWait(String(body.loginId ?? ''), env)
      if (login.status !== 'done') return { status: login.status }
      // Confirmed: create the connection with the platform credentials the
      // login returned, paired with the scanning owner — no review needed.
      const conn = {
        id: `im_${randomBytes(4).toString('hex')}`,
        platform: platform.id,
        account: login.connection.account,
        botId: bot.id,
        settings: login.connection.settings ?? {},
        secrets: {},
        enabled: true,
        paired: login.owner === undefined ? [] : [{ id: login.owner.id, name: login.owner.name, at: Date.now() }],
        requests: [],
        chats: login.owner === undefined ? {} : { [login.owner.id]: { kind: 'direct', title: login.owner.name, at: Date.now() } },
        createdAt: Date.now(),
      }
      for (const [key, value] of Object.entries(login.connection.secrets ?? {})) {
        const name = secretName(conn, key)
        await rt.secretEndpoint('secret-set', { name, value, purpose: `${platform.name} IM bot`, scope: [] })
        conn.secrets[key] = name
      }
      connections()[conn.id] = conn
      await rt.save()
      await sync()
      return { status: 'done', id: conn.id }
    },
  }

  const dispatchEndpoint = async (endpoint, body) => {
    const result = await endpoints[endpoint]?.(body ?? {})
    if (result === undefined) throw new Error(`Unknown endpoint ${endpoint}`)
    if (endpoint !== 'im-retry') void sync()
    void diffCards()
    return result
  }
  const imEndpoint = (endpoint, body) => trackOutbound(dispatchEndpoint(endpoint, body))

  // ------------------------------------------------------------------ im via
  // IM-originated user messages, keyed by session and event seq, so the client
  // can tag a message with the platform it came from. A Session's entries go
  // when it stops being the chat's current part.
  const imVia = new Map()
  // Live-only launch facts: replayed/persisted work must not inherit a new turn's chat.
  const turnWork = new Map()
  // Live-only IM launch chat of a background job (`job:<jobId>`) or a one-shot
  // subagent (`child:<childId>`), carried past the end of the turn that started it
  // so a settlement notice arriving in a later turn can still find its originating
  // chat. Only single-use work may be carried: job ids are never reused and a job
  // settles exactly once, and a one-shot child cannot be resumed, so neither can
  // ever settle a second time into the carried chat. A continuable child is never
  // carried: the harness emits no delivery mode or activation epoch on catalog or
  // settlement entries, `delivery: 'caller'` children settle without any notice
  // (so nothing would consume the record), and a later resume — which emits no
  // catalog event — cannot be told apart from the first activation. Their late
  // notices intentionally stay fail-closed; same-turn ownership (`turnWork`) is
  // unaffected. Records survive neither a restart (notices are live-only) nor the
  // owner session's death, and a suppressed or never-sent notice leaves one
  // bounded dead entry at worst.
  const launchOrigins = new Map()
  const noteLaunchOrigin = (key, sessionId, origin) => {
    launchOrigins.delete(key)
    launchOrigins.set(key, { sessionId, origin, at: Date.now() })
    while (launchOrigins.size > LAUNCH_ORIGINS_MAX) launchOrigins.delete(launchOrigins.keys().next().value)
  }
  const forgetLaunchOrigin = (kind, id) => launchOrigins.delete(`${kind}:${id}`)
  // The job or child a settlement notice names: `tool-jobs` notices lead with
  // `background job <jobId>` (the truncated fallback carries no id), subagent
  // notices name the child as their sender. Non-terminal progress notices
  // emitted by steer's `detachAfter` set `source.progress === true` while the
  // job is still running, so IM routing retains the job's launch record until
  // the terminal completion notice arrives.
  const noticeIdentity = (message) => {
    const source = message?.source
    if (source?.kind === 'tool-jobs') {
      const text = message.content?.[0]?.text
      const id = typeof text === 'string' ? /^background job (\S+)(?=\s|$)/.exec(text)?.[1] : undefined
      return { kind: 'job', id, progress: source.progress === true }
    }
    if (source?.kind === 'subagent-settled') return { kind: 'child', id: source.senderSessionId, progress: false }
    return { kind: undefined, id: undefined, progress: false }
  }
  const ownsNotice = (sessionId, message) => {
    if (rt.groupOwners.has(sessionId)) return false
    const { kind, id } = noticeIdentity(message)
    const launch = kind === 'job' ? turnWork.get(sessionId)?.jobs.get(id)
      : kind === 'child' ? turnWork.get(sessionId)?.children.get(id)?.origin
        : undefined
    return sameImOrigin(launch, origins.get(sessionId)) && originOf(sessionId) !== undefined
  }
  // Every terminal settlement notice is one-shot: the first one that names a
  // launch consumes its same-turn ownership whether the turn can claim it or
  // not. Non-terminal job progress notices (`progress: true`) leave the job's
  // record intact until the terminal notice arrives. A continuable subagent
  // resumed afterwards — by any chat or by non-IM input, which the parent
  // Session never records — must never inherit the first launch's chat for the
  // work that resume gave it, and nothing may migrate a spent launch past turn/end.
  const consumeNoticeLaunch = (sessionId, message) => {
    const { kind, id, progress } = noticeIdentity(message)
    if (id === undefined || progress) return
    const work = turnWork.get(sessionId)
    if (work === undefined) return
    if (kind === 'job') work.jobs.delete(id)
    else if (kind === 'child') work.children.delete(id)
  }
  // Shared saved-origin restoration for background task reports and IM dispatch returns
  // (`reply` / `report`). Never lets an async return retroactively claim a turn that began
  // with non-IM input, and never re-arms a group while a live Web round or late Web member
  // is still working in that group.
  const restoreSavedOrigin = (sessionId, saved, { roomId, requireBinding = false, dropWhenUnsaved = false } = {}) => {
    if (roomId !== undefined) {
      const room = rt.roomOf(roomId)
      const roomSid = room === undefined ? undefined : rt.sessionOfRoom(room)
      if (roomSid === undefined) return
      const valid = saved !== undefined && saved.mixed !== true
        && originFromSaved(saved) !== undefined
        && (!requireBinding || saved.binding === `room:${room.id}`)
      if (valid) {
        if (nonImTurn.has(sessionId)) {
          dropOrigin(roomSid)
          return
        }
        const live = origins.get(roomSid)
        if (live === undefined && !hasActiveWebWork(room, sessionId) && !mixed.has(roomSid)) {
          // Restore after restart even while sibling IM tasks run, but never reopen
          // an active round, live Web work, or a round blocked by conflicting IM claims.
          claimOrigin(roomSid, saved.connId, saved.chatKey, saved.senderId, saved.binding)
        } else if (live !== undefined && !sameImChat(live, saved)) {
          // A different IM chat currently owns the room; mix so neither chat sees the other's report.
          dropOrigin(roomSid)
        }
      } else {
        const hadOrigin = origins.has(roomSid)
        const hadActiveWeb = dropWhenUnsaved && hasActiveWebWork(room, sessionId)
        if (!hadOrigin) nonImTurn.add(sessionId)
        roomWebRounds.add(room.id)
        if (saved !== undefined || hadOrigin || hadActiveWeb) {
          dropOrigin(roomSid)
        }
      }
      return
    }
    const ownerBotId = rt.chatOwners.get(sessionId)
    const valid = saved !== undefined && saved.mixed !== true
      && originFromSaved(saved) !== undefined
      && (!requireBinding || (ownerBotId !== undefined && saved.binding === `bot:${ownerBotId}`))
    if (!valid || nonImTurn.has(sessionId)) {
      if (!valid && !origins.has(sessionId)) nonImTurn.add(sessionId)
      if (nonImTurn.has(sessionId) || saved !== undefined || dropWhenUnsaved) {
        if (saved !== undefined) {
          markWithheldOrigin(
            sessionId,
            valid || saved.mixed === true ? 'turn origin was dropped or mixed' : 'IM origin is no longer routable',
            saved.mixed === true ? undefined : platformOfOrigin(saved.connId),
          )
        }
        dropOrigin(sessionId)
      }
      return
    }
    claimOrigin(sessionId, saved.connId, saved.chatKey, saved.senderId, saved.binding)
  }
  // The reply of a turn that a late background job or subagent settlement notice
  // joins must reach the chat whose IM turn launched that work. `turnWork` is gone
  // once the launching turn ended, so `ownsNotice` cannot see these; the carried
  // launch record re-arms the turn for the originating chat through the exact
  // checks `restoreSavedOrigin` applies to task reports and dispatch returns:
  // a live paired connection, the binding the chat asked, a turn that did not
  // begin with non-IM input, and no conflicting live IM claim. Anything else —
  // a non-IM turn, another chat's turn, a mixed round, a rebound or unpaired
  // chat — drops the origin so neither chat leaks into the other. The one-shot
  // record is consumed whatever the outcome: the notice it explains is already
  // inside this turn, and a later settlement is a different notice with no
  // recorded launch basis, which must fail closed.
  const restoreLateNoticeOrigin = (sessionId, message) => {
    const { kind, id, progress } = noticeIdentity(message)
    if (id === undefined) return false
    const key = `${kind}:${id}`
    const record = launchOrigins.get(key)
    if (!progress) launchOrigins.delete(key)
    if (record === undefined || record.sessionId !== sessionId || rt.groupOwners.has(sessionId)) return false
    const roomId = rt.roomOf(sessionId)?.id
    restoreSavedOrigin(sessionId, record.origin, { roomId, requireBinding: true, dropWhenUnsaved: true })
    const live = origins.get(sessionId)
    return live !== undefined && sameImChat(live, record.origin) && originOf(sessionId) !== undefined
  }
  const admitImRpc = (sessionId, rpcId, savedRequest, eventSeq) => {
    const platform = rpcId.split(':', 2)[1]
    if (Number.isInteger(eventSeq)) {
      for (const sid of imVia.keys()) if (sid !== sessionId && !rt.chatOwners.has(sid)) imVia.delete(sid)
      const seqs = { ...imVia.get(sessionId), [eventSeq]: platform }
      const keys = Object.keys(seqs)
      if (keys.length > IM_VIA_SEQS_MAX) {
        keys.sort((a, b) => Number(a) - Number(b))
        for (let i = 0; i < keys.length - IM_VIA_SEQS_MAX; i += 1) delete seqs[keys[i]]
      }
      imVia.set(sessionId, seqs)
    }
    // Unknown requests cannot claim a chat. Consumed requests are ignored above,
    // including redelivery after their turn ended; they must not claim it again.
    const asked = requests.get(rpcId)
    requests.delete(rpcId)
    if (savedRequest !== undefined) {
      const { conn, entry } = savedRequest
      entry.consumedOn = sessionId
      void rt.save().catch(() => {})
      claimOrigin(sessionId, conn.id, entry.chatKey, entry.senderId, entry.binding)
    } else if (asked === undefined) dropOrigin(sessionId, platform)
    else {
      consumedRequests.add(rpcId)
      if (consumedRequests.size > CONSUMED_REQUESTS_KEEP) consumedRequests.delete(consumedRequests.values().next().value)
      restoreCardRoomOrigin(sessionId, asked.roomCardOrigin)
      claimOrigin(sessionId, asked.connId, asked.chatKey, asked.senderId, asked.binding)
    }
  }
  // Classifies a user message pulled directly from a room Session's inbox (drainRoomInbox)
  // through the same IM claim/drop/consume state machine as a normal user/message event.
  const classifyRoomUserSource = (roomSid, source) => {
    const room = rt.roomOf(roomSid)
    if (room === undefined) return { ignored: true, origin: undefined }
    const rpcId = source?.rpcId
    if (typeof rpcId === 'string' && consumedRequests.has(rpcId)) return { ignored: true, origin: undefined }
    const savedRequest = weixinRequestOf(source, roomSid)
    if (savedRequest?.entry.consumedOn !== undefined) return { ignored: true, origin: undefined }
    if (isContextOnlySource(source)) return { ignored: true, origin: undefined }
    if (typeof rpcId === 'string' && rpcId.startsWith('im:')) {
      admitImRpc(roomSid, rpcId, savedRequest)
      return { ignored: false, origin: captureImOrigin(roomSid) }
    }
    nonImTurn.add(roomSid)
    if (origins.has(roomSid)) dropOrigin(roomSid)
    roomWebRounds.add(room.id)
    return { ignored: false, origin: undefined }
  }
  const imViaView = () => {
    for (const sessionId of imVia.keys()) if (!rt.chatOwners.has(sessionId)) imVia.delete(sessionId)
    return Object.fromEntries([...imVia.entries()].map(([sessionId, seqs]) => [sessionId, { ...seqs }]))
  }

  // ----------------------------------------------------------------- outbound
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      turnWork.set(session.id, { turn: event.data?.turn, jobs: new Map(), children: new Map() })
      nonImTurn.delete(session.id)
      nonImInput.delete(session.id)
      memberRoundOrigins.delete(session.id)
      const room = rt.roomOf(session.id)
      if (room === undefined) {
        resetOrigin(session.id)
      } else {
        const working = rt.roomActive?.(room.id)
          || [...rt.groupOwners].some(([id, owner]) => owner.roomId === room.id && rt.live.get(id)?.turn !== undefined)
          || [...rt.switchJobs()].some(job => job.roomId === room.id)
        // A group's own Session can start a turn for the last member's late result after
        // its relay turn ended, when no work looks active. Keep the origin until the
        // turn's first message says whether it continues the work the chat asked for.
        if (!working) pendingReset.add(session.id)
      }
    }
    if (event.type === 'job/registered' && event.data?.owner === session.id && typeof event.data.jobId === 'string') {
      const origin = captureImOrigin(session.id)
      if (origin !== undefined) turnWork.get(session.id)?.jobs.set(event.data.jobId, origin)
    }
    // A job whose owner or the whole service is being torn down never reports a
    // completion notice (`deliverSettlement` skips `teardown` settlements), so its
    // launch record is dead weight the moment it settles — whether it is still a
    // same-turn fact waiting to migrate or already a carried cross-turn one.
    if (event.type === 'job/settled' && event.data?.cause === 'teardown' && typeof event.data.jobId === 'string') {
      turnWork.get(session.id)?.jobs.delete(event.data.jobId)
      forgetLaunchOrigin('job', event.data.jobId)
    }
    // Catalog entries are emitted on child creation, not when an existing child resumes.
    // Every catalog version carries the child id and mode; the version only adds fields
    // (v3 names), so any complete one-shot or continuable entry records the launch.
    if (event.type === 'subagent/catalog' && Number.isInteger(event.data?.version) && event.data.version >= 0
      && ['one-shot', 'continuable'].includes(event.data.mode) && typeof event.data.childId === 'string') {
      const origin = captureImOrigin(session.id)
      if (origin !== undefined) turnWork.get(session.id)?.children.set(event.data.childId, { origin, mode: event.data.mode })
    }
    if (event.type === 'user/message') {
      const source = event.data?.source
      if (typeof source?.rpcId === 'string' && consumedRequests.has(source.rpcId)) return
      const savedRequest = weixinRequestOf(source, session.id)
      if (savedRequest?.entry.consumedOn !== undefined) return
      // Host-injected context (memory recall, time context, silent Bot notes/cancellations/
      // stops) and foreground handoffs never touch pendingReset or drop/mix the IM origin.
      if (isContextOnlySource(source) || (source?.kind === SOURCE_KIND && source.role === 'task-handoff')) {
        // intentionally ignored
      } else {
        const imOrigin = source?.imOrigin
        const rpcId = source?.rpcId
        // A late member result, part-switch handoff, or task report continues the work the
        // chat asked for; any other first message starts a fresh turn, which clears the
        // previous turn's origin.
        const isTaskReport = source?.kind === SOURCE_KIND && source.role === 'task-report'
          && typeof source.taskId === 'string'
        const isDispatchReturn = source?.kind === SOURCE_KIND && (source.role === 'reply' || source.role === 'report')
          && (typeof source.replyTo === 'string' || typeof source.coordCallId === 'string' || (imOrigin !== null && typeof imOrigin === 'object'))
        const isOpeningPost = source?.kind === SOURCE_KIND && source.role === 'post' && source.openingPost === true
        const continuesRoomWork = typeof imOrigin === 'string' || isTaskReport
          || (source?.kind === SOURCE_KIND && source.role === 'post' && !isOpeningPost)
        if (pendingReset.delete(session.id) && !continuesRoomWork) {
          forgetHeldOrigins(session.id)
          resetOrigin(session.id)
        }
        if (typeof rpcId === 'string' && rpcId.startsWith('api:') && !origins.has(session.id)) apiOrigins.add(session.id)
        if (source?.kind === 'tool-jobs' || source?.kind === 'subagent-settled') {
          const owned = ownsNotice(session.id, event.data)
          consumeNoticeLaunch(session.id, event.data)
          if (!owned && !restoreLateNoticeOrigin(session.id, event.data)) {
            dropOrigin(session.id)
            const member = rt.groupOwners.get(session.id)
            if (member !== undefined) {
              const roomSid = rt.sessionOfRoom(rt.roomOf(member.roomId))
              if (roomSid !== undefined) {
                pendingReset.delete(roomSid)
                dropOrigin(roomSid)
              }
            }
          }
        } else if (typeof imOrigin === 'string') {
          const resumed = resumedOrigins.get(imOrigin)
          resumedOrigins.delete(imOrigin)
          if (resumed === undefined) dropOrigin(session.id)
          else claimOrigin(session.id, resumed.connId, resumed.chatKey, resumed.senderId, resumed.binding)
        } else if (isTaskReport) {
          // Resolve the persisted `imOrigin` from `rt.coordDb` (`works`) or legacy `task.imOrigin`
          // so deferred redelivery and post-restart recovery never lose the IM chat claim.
          // For group tasks, `onRoomLine` reads `originOf(room.sessionId)`, so restore onto
          // the group's own Session without clobbering an unrelated live group origin.
          const saved = taskReportImOrigin(source.taskId, imOrigin)
          const roomId = typeof source.roomId === 'string' && source.roomId !== '' ? source.roomId : undefined
          restoreSavedOrigin(session.id, saved, { roomId, requireBinding: false, dropWhenUnsaved: false })
        } else if (isDispatchReturn) {
          // Restore the originating IM chat when a Bot reply or group report returns for
          // work dispatched from an IM turn (#1836, #1894), consulting `rt.coordDb`
          // (`calls`/`works`) first with pairing, binding and anti-mix checks. Non-IM
          // dispatch returns joining an IM turn drop origin, and IM dispatch returns
          // joining a non-IM turn never hijack it.
          const coordSaved = coordImOriginOfCall(source.replyTo, source.coordCallId)
          const saved = coordSaved !== undefined
            ? coordSaved
            : (rt.imReplyOrigin?.(source.replyTo) ?? normalizeCoordImOrigin(imOrigin))
          const owner = rt.groupOwners.get(session.id)
          restoreSavedOrigin(session.id, saved, { roomId: owner?.roomId, requireBinding: true, dropWhenUnsaved: true })
        } else if (typeof rpcId === 'string' && rpcId.startsWith('im:')) {
          admitImRpc(session.id, rpcId, savedRequest, event.seq)
        } else {
          // Non-IM input can join an already-claimed IM turn, but a turn that started with
          // non-IM input must not be retroactively claimed by an async dispatch or task return.
          const room = rt.roomOf(session.id)
          if (room !== undefined) {
            const preservesRoomOrigin = continuesRoomWork || source?.kind === REPLY_KIND
            if (!preservesRoomOrigin) {
              // Any non-IM input joining a group (Web/Desktop/App user message, external
              // post_to_group, schedule, or goal step) immediately cuts off external IM
              // forwarding so private group replies never leak to an IM chat. Like a Bot
              // session, the turn keeps its non-IM character even when a later IM message
              // joins and claims it, so work launched here never migrates an IM origin.
              nonImTurn.add(session.id)
              if (origins.has(session.id)) dropOrigin(session.id)
              roomWebRounds.add(room.id)
            } else if (!origins.has(session.id)) {
              roomWebRounds.add(room.id)
            }
          } else {
            const memberOwner = rt.groupOwners.get(session.id)
            if (memberOwner !== undefined) {
              const memberRoom = rt.roomOf(memberOwner.roomId)
              const memberRoomSid = memberRoom === undefined ? undefined : rt.sessionOfRoom(memberRoom)
              const imGroupCall = source?.kind === SOURCE_KIND && source.role === 'room'
                && memberRoomSid !== undefined && origins.has(memberRoomSid) && !mixed.has(memberRoomSid)
              if (imGroupCall) {
                const roomOrigin = origins.get(memberRoomSid)
                const round = memberRoundOrigins.get(session.id)
                const clean = !nonImTurn.has(session.id) && !nonImInput.has(session.id)
                  && (round === undefined || (round.mixed !== true && round.roomId === memberRoom.id && sameImChat(round.origin, roomOrigin)))
                memberRoundOrigins.set(session.id, clean ? { roomId: memberRoom.id, origin: { ...roomOrigin } } : { mixed: true })
              } else {
                memberRoundOrigins.set(session.id, { mixed: true })
                nonImTurn.add(session.id)
                if (memberRoom !== undefined && (memberRoomSid === undefined || !origins.has(memberRoomSid))) {
                  roomWebRounds.add(memberRoom.id)
                }
              }
            } else {
              if (!origins.has(session.id)) nonImTurn.add(session.id)
              nonImInput.add(session.id)
            }
          }
        }
      }
    }
    if (event.type === 'turn/end') {
      // A background job or subagent started in a clean IM turn outlives it: carry
      // its launch origin past this turn's end so a settlement notice arriving in a
      // later turn can still reach the originating chat (#2033). A turn whose origin
      // was dropped or mixed migrates nothing — results of mixed work must fail
      // closed rather than inherit the chat — and neither does one that began with
      // non-IM input. Entries are only carried while the turn's final live origin
      // still names the same chat they captured; a reset-and-reclaimed turn (or a
      // foreground handed off to a background task, which clears the live origin
      // mid-turn) keeps nothing. Work whose settlement notice already arrived —
      // consumed when the notice was handled — is no longer here to migrate, so a
      // continuable subagent resumed by another chat or by non-IM input can never
      // settle a second time into the first launch's chat.
      const done = turnWork.get(session.id)
      const finalOrigin = origins.get(session.id)
      if (done !== undefined && !mixed.has(session.id) && !nonImTurn.has(session.id) && finalOrigin !== undefined) {
        for (const [jobId, origin] of done.jobs) {
          if (sameImChat(origin, finalOrigin)) noteLaunchOrigin(`job:${jobId}`, session.id, origin)
        }
        for (const [childId, child] of done.children) {
          // Only one-shot children may cross turn/end: they settle exactly once and
          // cannot be resumed. A continuable child can settle once per activation,
          // `delivery: 'caller'` activations settle without any notice at all, and a
          // resume emits no catalog event — with no epoch or delivery mode on the
          // wire, a carried record could not tell the first launch's settlement from
          // a later, possibly non-IM, epoch's, so it would leak across contexts.
          if (child.mode === 'one-shot' && sameImChat(child.origin, finalOrigin)) noteLaunchOrigin(`child:${childId}`, session.id, child.origin)
        }
      }
      turnWork.delete(session.id)
      nonImTurn.delete(session.id)
      nonImInput.delete(session.id)
      memberRoundOrigins.delete(session.id)
      // A group's own Session ends its relay turn at once while its members keep
      // working and post later; only a Bot's turn ending ends the chat's claim. A
      // pending reset means the turn never got a message to classify, so apply it now.
      if (rt.roomOf(session.id) === undefined) {
        recordWithheldQuestions()
        resetOrigin(session.id)
        detachHeldOrigin(session.id)
      } else if (pendingReset.delete(session.id)) {
        resetOrigin(session.id)
      }
    }
    const botId = rt.chatOwners.get(session.id)
    if (botId === undefined || rt.taskOwners?.has(session.id)) {
      // A group's own chat has no Bot of its own (onRoomLine handles it), and a background
      // task reports back through its foreground chat rather than streaming raw lines to IM.
      imVia.delete(session.id)
      return
    }
    const origin = originOf(session.id)
    const liveEntry = rt.live?.get(session.id)
    const liveInfo = liveEntry?.info
    // The audience filter is a QQ-only quota adaptation: bots messaging each
    // other stay off the limited passive-reply budget. Other platforms keep
    // their exact source-kind classification and rendering behavior.
    const qqOrigin = origin?.conn?.platform === 'qq'
    const silentBotTurn = liveEntry?.userInput !== true && (qqOrigin
      ? liveInfo?.kind === SOURCE_KIND && liveInfo.audience !== 'user'
      : liveInfo?.kind === SOURCE_KIND)
    const displayItems = rt.displayItems(session.id, [event])
    const outboundItems = qqOrigin ? [] : displayItems
    if (qqOrigin) {
      // QQ passive replies have a hard per-inbound-message quota. One assistant
      // event can carry many progress text blocks; send consecutive blocks as one
      // reply so the final answer is not pushed past that quota.
      const botTriggered = silentBotTurn
      let pendingText = ''
      const flushText = () => {
        if (pendingText !== '') outboundItems.push({ kind: 'bot', text: pendingText })
        pendingText = ''
      }
      // One assistant event blocks are separate chunks of Markdown; coalescing
      // must not let an unclosed code fence in the first block swallow the next
      // block (image and file links in it are extracted before rendering). When
      // the pending text ends inside a fence, close that fence at the join.
      const unclosedFence = (markdown) => {
        let open
        for (const line of markdown.split('\n')) {
          const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)
          if (fence === null) continue
          if (open === undefined) open = fence[1][0].repeat(fence[1].length)
          else if (fence[1][0] === open[0] && fence[1].length >= open.length) open = undefined
        }
        return open
      }
      const appendText = (text) => {
        if (pendingText === '') {
          pendingText = text
          return
        }
        const fence = unclosedFence(pendingText)
        pendingText = fence === undefined
          ? `${pendingText}\n\n${text}`
          : `${pendingText}\n${fence}\n\n${text}`
      }
      for (const item of displayItems) {
        if (item.kind === 'bot') {
          if (!shouldHideSilentText(item.text, botTriggered)) appendText(item.text)
        } else {
          flushText()
          outboundItems.push(item)
        }
      }
      flushText()
    }
    for (const item of outboundItems) {
      if (item.kind !== 'bot' && (item.kind !== 'view' || item.pending === true)) continue
      if (origin === undefined) {
        warnWithheldOrigin(session.id, event.data?.turn ?? turnWork.get(session.id)?.turn)
        continue
      }
      const body = item.kind === 'bot' ? item.text : viewCardImText({ title: item.title, view: item.view }) || (item.title ?? '')
      if (item.kind === 'bot' && shouldHideSilentText(body, silentBotTurn)) continue
      sendReply(origin, body, { sessionId: session.id, botId })
    }
  })

  let pendingRoomImText = null
  rt.withRoomImText = (roomId, botId, text, fn) => {
    const prev = pendingRoomImText
    pendingRoomImText = typeof text === 'string' && text.trim() !== '' ? { roomId, botId, text } : null
    try {
      return fn()
    } finally {
      pendingRoomImText = prev
    }
  }

  rt.onRoomLine((room, line) => {
    if (line.questionId !== undefined || line.viewId !== undefined) return
    if (line.botId === undefined || line.kind !== undefined || typeof line.text !== 'string' || line.text.trim() === '') return
    const roomSessionId = room.sessionId ?? room.id
    let rawImText
    if (pendingRoomImText !== null && pendingRoomImText.roomId === room.id && pendingRoomImText.botId === line.botId) {
      rawImText = pendingRoomImText.text
      pendingRoomImText = null
    }
    const origin = originOf(roomSessionId)
    if (origin === undefined) {
      warnWithheldOrigin(roomSessionId, turnWork.get(roomSessionId)?.turn)
      return
    }
    const body = rawImText !== undefined
      ? (rt.redactGroupVault?.(roomSessionId, rawImText) ?? rawImText)
      : line.text
    sendReply(origin, body, { sessionId: roomSessionId, botId: line.botId, prefix: `**${line.who}**: ` })
  })

  rt.onApproval((kind, data) => {
    if (kind === 'open') {
      if (stopped || data.botId === undefined) return
      // Snapshot localOnly synchronously while the approval is live in `pending` so a fast
      // settlement cannot flip `isPrivacyApproval` / `isLocalOnlyApproval` before the async send task runs.
      const localOnly = isLocalOnlyApprovalEntry(data)
      void trackOutbound((async () => {
        const origin = approvalOrigin(data)
        if (origin === undefined) return
        const bot = rt.botOf(data.botId)
        if (localOnly || isLocalOnlyApprovalEntry(data)) {
          await sendCard(origin.conn, `p:${data.id}`, [{ chatKey: origin.chatKey, chat: origin.chat }], text('privacyApproval', { bot: bot?.name ?? '?' }))
          return
        }
        const buttons = imPlatform(origin.conn.platform)?.buttons === true ? cardButtons.approval(data.id) : undefined
        await sendCard(origin.conn, `a:${data.id}`, [{ chatKey: origin.chatKey, chat: origin.chat }], cardText.approval(bot?.name ?? '?', data), buttons, true)
      })().catch(error => rt.warn('ds-bot: im approval card failed: %s', error)))
      return
    }
    if (kind !== 'settled' || stopped) return
    void trackOutbound((async () => {
      for (const conn of Object.values(connections())) {
        await settleCard(conn.id, `a:${data.id}`, data.outcome === 'allowed-once' ? text('allow') : data.outcome === 'rejected' ? text('reject') : text('answered'))
        await settleCard(conn.id, `p:${data.id}`, text('answered'))
        await settledEdits(conn)
      }
    })().catch(() => {}))
  })

  rt.onSaved(() => {
    if (stopped) return
    const hasConns = Object.keys(connections()).length > 0
    if (!hasConns && runners.size === 0 && launchOrigins.size === 0 && sentQuestions.size === 0 && withheldQuestions.size === 0) {
      return
    }
    // A notice can only ever arrive on the exact Session that launched the work,
    // so once no live Bot, task, group or member owns that Session any longer —
    // the Bot was deleted or the part was archived — the record is dead weight.
    // (Live jobs die with their owner agent on a part switch, so no notice can
    // follow a Session that left the live set.)
    for (const [key, record] of launchOrigins) {
      if (!rt.chatOwners.has(record.sessionId) && !rt.roomOwners.has(record.sessionId) && !rt.groupOwners.has(record.sessionId)) {
        launchOrigins.delete(key)
      }
    }
    recordWithheldQuestions()
    void trackOutbound(diffCards().then(settleGone).catch(() => {}))
    if (recoverySavesInFlight === 0) void trackOutbound(sync().catch(() => {}))
  })

  const drainOutboundBounded = async (ms = DISPOSE_DRAIN_MS) => {
    const deadline = Date.now() + ms
    while (outboundWork.size > 0) {
      const left = deadline - Date.now()
      if (left <= 0) break
      let timer
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, left)
        timer.unref?.()
      })
      await Promise.race([Promise.allSettled([...outboundWork]), timeout])
      clearTimeout(timer)
    }
  }

  let interval
  ctx.effect(() => {
    interval = setInterval(() => {
      if (Object.keys(connections()).length === 0 && runners.size === 0) return
      void trackOutbound(rt.refresh().then(() => sync({ retryRecovery: true })).catch(() => {}))
    }, RECONCILE_MS)
    interval.unref?.()
    void trackOutbound(rt.load().then(() => sync()).catch(() => {}))
    return () => {
      stopped = true
      clearInterval(interval)
      resumedOrigins.clear()
      launchOrigins.clear()
      taintedCoordWorks.clear()
      withheldQuestions.clear()
      sentQuestions.clear()
      return Promise.all([...runners.keys()].map(stop)).then(async () => {
        await drainOutboundBounded()
        runtimeWritesClosed = true
        for (const held of runtimes.values()) {
          if (held.timer !== undefined) {
            clearTimeout(held.timer)
            held.timer = undefined
          }
        }
        if (rt.readOnly() === undefined) {
          await Promise.allSettled([...runtimes.entries()].map(([id, held]) => queueRuntimeWrite(id, held, { force: true })))
        }
        for (;;) {
          const snapshot = new Map([...runtimes.values()].map(held => [held, held.write]))
          const pending = [...snapshot.values()].filter(Boolean)
          if (pending.length === 0) break
          await Promise.allSettled(pending)
          if ([...runtimes.values()].every(held => held.write === snapshot.get(held))) break
        }
      })
    }
  }, 'ds-bot: im')

  const imView = () => ({ connections: Object.values(connections()).map(viewOf), platforms: IM_PLATFORMS.filter(platform => adaptersFor().includes(platform.id)).map(platform => platform.id) })
  const imStatusView = () => Object.fromEntries([...new Set([...statuses.keys(), ...sendStatuses.keys()])].map((id) => {
    const status = combinedStatus(id)
    return [id, { state: status.state, ...(status.error !== undefined ? { error: status.error } : {}), at: status.at }]
  }))

  Object.assign(rt, { imView, imStatusView, imViaView, questionImWithheld, imEndpoint, imWhenIdle, holdImOrigin, peekImOrigin, dropImOrigin, captureImOrigin, coordWorkImOrigin, clearImOrigin, clearRoomWebRound, taintRoomImOrigin, classifyRoomUserSource,
    taskReportHasImOrigin: taskId => taskReportImOrigin(taskId)?.connId !== undefined,
  })
}
