// Shared in-app "What's new" / release-notes dialog used by both the desktop app UI
// and the DSH plugin client. Reads offline release data generated from release-notes.json
// and CHANGELOG.md, follows --bt-* theme tokens, and shows only the current version's
// highlights (with a footer link to the full GitHub changelog for earlier releases).
import { createElement as h, useEffect, useId, useMemo, useRef, useState } from 'react'
import { MAIN_LOOK } from './characters.js'
import { language, t } from './i18n.js'
import { ArrowUpRightIcon, CloseIcon } from './icons.js'
import { toTraditional } from './locales/zh-tw.js'
import { BotMark } from './mark.js'
import { matchProviderId, ProviderLogo } from './provider-logos.js'
import { Dialog } from './ui/dialog.js'
import {
  cleanSemver,
  getReleaseEntry,
  RELEASE_NOTES,
  safeHttpsUrl,
  selectReleaseNotes,
} from '../shared/release-notes.js'

const DEFAULT_RELEASES_URL = 'https://github.com/Fei-Craft/DS-Bot/releases'

function localizeSponsor(sponsor) {
  if (!sponsor) return undefined
  return {
    ...sponsor,
    title: toTraditional(sponsor.title),
    body: toTraditional(sponsor.body),
    ...(sponsor.ctaLabel ? { ctaLabel: toTraditional(sponsor.ctaLabel) } : {}),
    ...(sponsor.setupLabel ? { setupLabel: toTraditional(sponsor.setupLabel) } : {}),
  }
}

function localizeBlock(entry, loc) {
  const picked = selectReleaseNotes(entry, loc)
  if (picked === null) return null
  const wantsTraditional = /^zh-(tw|hk|mo|hant)/iu.test(String(loc ?? ''))
  if (wantsTraditional && picked.locale.toLowerCase() === 'zh') {
    return {
      ...picked,
      ...(picked.intro ? { intro: toTraditional(picked.intro) } : {}),
      items: picked.items.map(toTraditional),
      ...(picked.outro ? { outro: toTraditional(picked.outro) } : {}),
      ...(picked.sponsor ? { sponsor: localizeSponsor(picked.sponsor) } : {}),
    }
  }
  return picked
}

export function ReleaseNotesDialog({
  current = null,
  notesUrl = null,
  releases = RELEASE_NOTES,
  leaving = false,
  readOnly = false,
  actions = null,
  onClose,
  onSetupProvider,
}) {
  const titleId = useId()
  const dialogRef = useRef(null)
  const locale = language()

  const cleanCurrent = cleanSemver(current)
  const entry = useMemo(
    () => (cleanCurrent ? getReleaseEntry(cleanCurrent, releases) : null),
    [cleanCurrent, releases],
  )
  const block = useMemo(
    () => (entry ? localizeBlock(entry, locale) : null),
    [entry, locale],
  )

  const titleText = cleanCurrent
    ? t("What's new in v{version}", { version: cleanCurrent })
    : t('Release notes')
  const subtitle = entry?.date || ''

  const changelogHref = safeHttpsUrl(notesUrl) ?? DEFAULT_RELEASES_URL
  const sponsor = block?.sponsor ?? null
  const sponsorProvider = sponsor?.provider ?? null
  const sponsorHref = sponsor ? safeHttpsUrl(sponsor.url) : undefined

  // Verify the provider ID is an official built-in preset before exposing "Configure",
  // so a pre-existing custom gateway sharing the same ID is never opened as the sponsor.
  const canProbeProvider = !readOnly
    && Boolean(sponsorProvider)
    && typeof onSetupProvider !== 'function'
    && typeof actions?.openSettings === 'function'
    && typeof actions?.providers === 'function'
    && typeof actions?.providerDetail === 'function'
  const [verifiedSetup, setVerifiedSetup] = useState(null)
  useEffect(() => {
    if (!canProbeProvider) return undefined
    let live = true
    void Promise.resolve(actions.providerDetail(sponsorProvider))
      .then((detail) => {
        if (!live) return
        if (detail?.preset === true) {
          setVerifiedSetup({
            provider: sponsorProvider,
            actions,
            route: `${detail.isNew === true ? 'new' : 'provider'}:${sponsorProvider}`,
          })
        } else {
          setVerifiedSetup(null)
        }
      })
      .catch(() => {
        if (live) setVerifiedSetup(null)
      })
    return () => { live = false }
  }, [canProbeProvider, sponsorProvider, actions])

  const hasVerifiedRoute = canProbeProvider
    && verifiedSetup !== null
    && verifiedSetup.provider === sponsorProvider
    && verifiedSetup.actions === actions
  const canSetupSponsor = !readOnly && Boolean(sponsorProvider) && (typeof onSetupProvider === 'function' || hasVerifiedRoute)
  const handleSetupSponsor = () => {
    if (leaving || readOnly || !sponsorProvider) return
    if (typeof onSetupProvider === 'function') {
      onSetupProvider(sponsorProvider)
      return
    }
    if (!hasVerifiedRoute) return
    onClose?.()
    actions?.openSettings?.('models', verifiedSetup.route)
  }
  const sponsorLinkLabel = sponsor?.ctaLabel || (sponsorProvider ? t('Get API key') : t('Learn more'))
  const hasSponsorLogo = Boolean(sponsorProvider && matchProviderId({ provider: sponsorProvider }) !== null)
  const sponsorLogo = hasSponsorLogo ? h(ProviderLogo, { provider: sponsorProvider, size: 20 }) : null

  return h(Dialog, {
    open: true,
    leaving,
    dialogRef,
    initialFocusRef: dialogRef,
    ariaLabelledBy: titleId,
    escapePriority: 20,
    focusTrap: true,
    variant: 'modal', scrim: 'blur',
    className: 'bt-rn-dialog',
    onClose,
    header: h('div', { className: 'bt-rn-head' },
      h('span', { className: 'bt-rn-mark', 'aria-hidden': true },
        h(BotMark, { look: MAIN_LOOK, bot: { id: 'release-notes' }, size: 36, state: 'idle' })),
      h('div', { className: 'bt-rn-head-copy' },
        h('h2', { id: titleId, className: 'bt-rn-title' }, titleText),
        subtitle ? h('span', { className: 'bt-rn-sub' }, subtitle) : null),
      h('button', {
        type: 'button',
        className: 'bt-icon-btn bt-rn-close',
        'aria-label': t('Close'),
        onClick: () => { if (!leaving) onClose?.() },
      }, h(CloseIcon))),
  },
  h('div', { className: 'bt-rn-body' },
    entry && block
      ? h('section', { className: 'bt-rn-section', 'data-version': entry.version },
          block.intro ? h('p', { className: 'bt-rn-intro' }, block.intro) : null,
          h('ul', { className: 'bt-rn-list' },
            block.items.map((item, idx) => h('li', { key: `${entry.version}-${idx}`, className: 'bt-rn-item' },
              h('span', { className: 'bt-rn-dot', 'aria-hidden': true }),
              h('span', { className: 'bt-rn-text' }, item)))),
          block.outro ? h('p', { className: 'bt-rn-outro' }, block.outro) : null)
      : h('p', { className: 'bt-rn-empty' }, t('No release notes for this version yet.')),
    entry && sponsor
      ? h('aside', { className: 'bt-rn-sponsor', 'aria-label': t('Sponsored') },
          h('div', { className: 'bt-rn-sponsor-head' },
            sponsorLogo ? h('span', { className: 'bt-rn-sponsor-logo', 'aria-hidden': true }, sponsorLogo) : null,
            h('span', { className: 'bt-rn-sponsor-title' }, sponsor.title),
            h('span', { className: 'bt-tag bt-rn-sponsor-tag' }, t('Sponsored'))),
          h('p', { className: 'bt-rn-sponsor-body' }, sponsor.body),
          canSetupSponsor || sponsorHref
            ? h('div', { className: 'bt-rn-sponsor-actions' },
                canSetupSponsor
                  ? h('button', {
                      type: 'button',
                      className: 'bt-soft bt-soft-sm bt-rn-sponsor-setup',
                      onClick: handleSetupSponsor,
                    }, sponsor.setupLabel || t('Configure'))
                  : null,
                sponsorHref
                  ? h('a', {
                      className: 'bt-rn-sponsor-link',
                      href: sponsorHref,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                    }, sponsorLinkLabel, h(ArrowUpRightIcon))
                  : null)
            : null)
      : null),
  h('div', { className: 'bt-rn-foot' },
    h('a', {
      className: 'bt-rn-link',
      href: changelogHref,
      target: '_blank',
      rel: 'noopener noreferrer',
    }, t('Full changelog')),
    h('button', {
      type: 'button',
      className: 'bt-send bt-rn-ok',
      onClick: () => { if (!leaving) onClose?.() },
    }, t('Got it'))))
}
