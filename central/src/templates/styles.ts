export const styles = String.raw`.ats-frame{container-type:inline-size;width:100%;height:100%;font:500 16px Inter,Arial,sans-serif}
.ats-hero,.ats-hero *{box-sizing:border-box}
.ats-hero{background:var(--bg);color:var(--ink);width:100%;min-height:100%;display:flex;flex-direction:column;justify-content:center;padding:7cqw;line-height:1.35;position:relative;isolation:isolate}
.ats-hero h1{font-size:10cqw;line-height:1.01;letter-spacing:-.055em;margin:4cqw 0 0;color:inherit;font-weight:750;text-wrap:balance}
.ats-hero p{font:450 4.6cqw/1.42 Inter,Arial,sans-serif;margin:4cqw 0 6cqw;text-wrap:pretty}
.ats-hero .ats-kicker{font:bold 3cqw/1.5 Inter,Arial,sans-serif;letter-spacing:.12em}
.ats-hero .ats-link{display:flex;align-items:center;justify-content:center;gap:4cqw;background:var(--button);color:var(--on);border:0;border-radius:4cqw;width:100%;font:700 5cqw/1.1 Inter,Arial,sans-serif;padding:5cqw 0;text-decoration:none;cursor:pointer}
.ats-link:after{content:'↗'}
.ats-help{display:block;text-align:center;font-size:3.35cqw;margin-top:3cqw}
.ats-1 h1{font-size:13cqw;letter-spacing:-.065em}
.ats-1 i{color:var(--button)}
.ats-2,.ats-3,.ats-7,.ats-9{text-align:center}
.ats-seal{font-size:17cqw;margin:8cqw auto 0}
.ats-2 h1,.ats-3 h1,.ats-8 h1,.ats-6 h1{font-family:Georgia,serif;font-weight:400}
.ats-2 h1{font-size:14cqw}
.ats-portrait{width:42cqw;aspect-ratio:1;margin:0 auto 5cqw;border-radius:50%;background:#e4eafa;color:#3d4d79;display:grid;place-items:center}
.ats-3 h1{font-size:11cqw}
.ats-3 i{color:var(--button)}
.ats-4 s{display:block;font-weight:450;color:#77434b;text-decoration-thickness:.06em}
.ats-4 h1{font-size:11.8cqw}
.ats-4 .ats-link,.ats-2 .ats-link,.ats-8 .ats-link{border-radius:15cqw}
.ats-bubble{margin:9cqw 0 2cqw auto;max-width:76cqw;border-radius:6cqw 6cqw 1cqw 6cqw;background:#fff;padding:5cqw;box-shadow:0 2cqw 5cqw #1231;font-size:5.3cqw}
.ats-6{justify-content:flex-end;background:var(--bg)}
.ats-6 h1{font-size:12cqw}
.ats-book{width:40cqw;min-height:52cqw;margin:0 auto 6cqw;padding:5cqw 3cqw 4cqw 5cqw;display:flex;flex-direction:column;justify-content:space-between;background:linear-gradient(90deg,#853d24,#ef773c 7%,#d4572b 9%,#db5a2c 100%);color:#fff9d8;font-size:2.3cqw;text-align:left;box-shadow:2cqw 1cqw #fbefd7,3cqw 4cqw 6cqw #16352b55;transform:rotate(-7deg)}
.ats-book b{font:400 6.5cqw/.95 Georgia,serif;letter-spacing:-.06em}
.ats-book em{font-size:3cqw}
.ats-7 h1,.ats-9 h1{font-size:8.5cqw}
.ats-8 h1{font-size:10.6cqw;margin:7cqw 0}
.ats-by{font-size:3.6cqw;border-bottom:1px solid #fff6;padding-bottom:6cqw}
.ats-card{display:grid;background:#e9e0ff;padding:6cqw;border-radius:5cqw;margin-bottom:3cqw;color:#4522a2;font-size:4cqw}
.ats-card b{font-size:15cqw;letter-spacing:-.06em}
.ats-card small{font-size:7cqw}
.ats-10 ul{padding:0;margin:7cqw 0 0;list-style:none;font-size:5cqw}
.ats-10 li{border-top:1px solid #263d2b40;padding:2.8cqw 0}
.ats-10 li:before{content:'✓';padding-right:3cqw;font-weight:bold}
@media(forced-colors:active){.ats-hero .ats-link{border:2px solid ButtonText}}
.ats-frame{max-width:520px;margin-inline:auto;height:auto;overflow-wrap:anywhere}
.ats-hero{min-height:100svh;padding-block:max(6cqw,env(safe-area-inset-top)) max(6cqw,env(safe-area-inset-bottom))}
.ats-hero .ats-portrait{object-fit:cover}.ats-hero .ats-product{width:50%;max-height:56cqw;object-fit:contain;margin:0 auto 4cqw}
.ats-hero .ats-scene,.ats-hero.ats-6:before{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:-2}
.ats-hero.ats-6:before{content:"";background:linear-gradient(#0001,#000b 54%,#000e);z-index:-1}
.ats-hero.ats-6{background:var(--bg)}
.ats-hero details{font-size:4cqw;margin-top:1.5cqw}
.ats-action{position:sticky;bottom:0;z-index:1;align-self:stretch;background:var(--bg);padding-block:2cqw max(1cqw,env(safe-area-inset-bottom));overflow-wrap:anywhere}
.ats-6 .ats-action{background:linear-gradient(transparent,rgba(0,0,0,.85) 25%);border-radius:4cqw}
.ats-hero details[open]{max-height:45svh;overflow:auto}
.ats-live .ats-hero details,.ats-live .ats-hero .ats-help{font-size:max(.8rem,3.6cqw)}
.ats-live .ats-hero .ats-kicker{font-size:max(.75rem,3cqw)}
.ats-hero .ats-action summary{width:fit-content;margin-inline:auto}
.ats-hero .ats-action pre{user-select:text;-webkit-user-select:text;overflow-wrap:anywhere}
.ats-live .ats-hero{padding-bottom:1cqw}
.ats-live .ats-hero .ats-link{font-size:max(1rem,5cqw)}
.ats-preview .ats-action{padding-bottom:1cqw}
.ats-preview .ats-action details[open]{max-height:75cqw}
.ats-hero.ats-4 h1{font-size:8.2cqw}
.ats-frame .ats-hero.ats-4 s{font-size:.86em;margin-block:3cqw}
.ats-frame .ats-bubble{white-space:pre-wrap;margin-top:2cqw}
/* The illustrated inquiry is a preview. The SMS draft and copy control stay complete. */
.ats-frame .ats-bubble>span{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:4;line-height:1.35;max-height:5.4em;overflow:hidden}
.ats-hero.ats-7 .ats-book{min-height:44cqw}
.ats-hero.ats-7 .ats-product{max-height:44cqw}
@media(max-height:740px){.ats-frame .ats-hero.ats-4 h1{font-size:7.5cqw}.ats-hero .ats-action .ats-help{margin-top:2cqw}}
@media(max-height:420px){.ats-hero .ats-action{position:static}}
.ats-hero summary,.ats-hero details button{cursor:pointer;padding:10px}
.ats-hero pre{font:inherit;white-space:pre-wrap}

@media(max-height:740px){.ats-frame .ats-hero h1{font-size:9cqw}.ats-frame .ats-hero p{margin-block:3cqw}}

.ats-hero.ats-custom { gap: var(--custom-gap, 5cqw); text-align: center; }
.ats-hero.ats-custom[data-align='left'] { text-align: left; }
.ats-hero.ats-custom[data-layout='top'] { justify-content: flex-start; }
.ats-hero.ats-custom[data-layout='bottom'] { justify-content: flex-end; }
.ats-hero.ats-custom[data-spacing='tight'] { --custom-gap: 3cqw; }
.ats-hero.ats-custom[data-spacing='roomy'] { --custom-gap: 8cqw; }
.ats-frame .ats-hero.ats-custom h1 { font-size: var(--custom-title, 10cqw); margin: var(--custom-gap, 5cqw) 0 0; }
.ats-hero.ats-custom[data-hierarchy='compact'] { --custom-title: 8cqw; }
.ats-hero.ats-custom[data-hierarchy='display'] { --custom-title: 12cqw; }
.ats-frame .ats-hero.ats-custom .ats-custom-copy p { margin: var(--custom-gap, 5cqw) 0 0; }
.ats-hero.ats-custom[data-cta-shape='square'] .ats-link { border-radius: 0; }
.ats-hero.ats-custom[data-cta-shape='pill'] .ats-link { border-radius: 999px; }
.ats-hero.ats-custom[data-cta-position='bottom'] {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    justify-content: stretch;
    grid-template-rows: minmax(min-content, 1fr) auto;
}
.ats-hero.ats-custom[data-cta-position='bottom'] .ats-custom-copy { align-self: center; }
.ats-hero.ats-custom[data-cta-position='bottom'][data-layout='top'] .ats-custom-copy { align-self: start; }
.ats-hero.ats-custom[data-cta-position='bottom'][data-layout='bottom'] .ats-custom-copy { align-self: end; }

.ats-frame.ats-preview{height:100%;text-align:left}
.ats-frame.ats-preview .ats-hero{min-height:100%;padding-block:6cqw}
.ats-preview .ats-hero .ats-help,.ats-preview .ats-hero .ats-kicker{color:inherit;padding-inline:0}
.ats-preview .ats-hero summary{color:inherit}
.ats-frame .ats-hero .ats-help{line-height:1.45}
.ats-frame .ats-hero .ats-link{margin:0;text-align:center}
.ats-frame.ats-live .ats-hero .ats-link,.ats-frame.ats-live summary,.ats-frame.ats-live details button{min-height:48px}
.ats-hero .ats-link:focus-visible,.ats-hero summary:focus-visible,.ats-hero details button:focus-visible{outline:3px solid var(--ink);outline-offset:4px}
.ats-hero details button{font:inherit;color:inherit;background:transparent;border:1px solid currentColor;border-radius:2cqw}
.ats-hero [hidden],.ats-frame [data-qr][hidden]{display:none}
.ats-frame .ats-qr{display:none}
.ats-frame[data-desktop] .ats-hero{display:none}
.ats-frame[data-desktop] .ats-qr{display:grid;min-height:100svh;place-content:center;text-align:center;background:#fff;color:#172019}
.ats-qr img{width:192px;max-width:100%;margin:12px auto}
@media(max-height:640px){
 .ats-frame .ats-portrait{width:32cqw;margin-bottom:2cqw}
 .ats-frame .ats-product{max-height:40cqw}
 .ats-frame .ats-book{min-height:40cqw;margin-bottom:3cqw}
 .ats-frame .ats-bubble{margin-top:2cqw;padding:3cqw}
}

/* Live reachability: keep the CTA clear of notches and the home indicator.
   Horizontal safe areas pad the hero, so the action and its focus ring stay
   inside the readable area. */
.ats-frame.ats-live .ats-hero{padding-top:max(6cqw,env(safe-area-inset-top,0px));padding-left:max(7cqw,env(safe-area-inset-left,0px));padding-right:max(7cqw,env(safe-area-inset-right,0px))}
.ats-frame.ats-live .ats-hero .ats-action{padding-top:max(2cqw,8px);padding-bottom:max(12px,env(safe-area-inset-bottom,0px))}

/* Keyboard and touch: comfortable targets, focus scrolling, and an inset
   focus ring for controls inside the details scrollport. */
.ats-frame.ats-live .ats-hero .ats-link{padding-inline:max(16px,4cqw);overflow-wrap:anywhere;scroll-margin-block:24px;touch-action:manipulation}
.ats-frame.ats-live .ats-hero summary,.ats-frame.ats-live .ats-hero details button{min-height:48px;min-width:44px;scroll-margin-block:24px;touch-action:manipulation}
.ats-frame.ats-live .ats-hero details button{padding-inline:16px}
.ats-frame.ats-live .ats-hero .ats-link:focus-visible,.ats-frame.ats-live .ats-hero summary:focus-visible,.ats-frame.ats-live .ats-hero details button:focus-visible{outline:3px solid var(--ink);outline-offset:4px}
.ats-frame.ats-live .ats-hero summary:focus-visible,.ats-frame.ats-live .ats-hero details button:focus-visible{outline-offset:-3px}

/* Readable copy fallback: 1rem floors survive text enlargement, long copy
   wraps, and the opened details scrolls inside the viewport. */
.ats-frame.ats-live .ats-hero p{font-size:max(1rem,4.6cqw)}
.ats-frame.ats-live .ats-hero details,.ats-frame.ats-live .ats-hero .ats-help{font-size:max(1rem,3.6cqw);line-height:1.5}
.ats-frame.ats-live .ats-hero details{margin-top:max(8px,1.5cqw)}
.ats-frame.ats-live .ats-hero details p{font-size:max(1rem,4.6cqw);line-height:1.5;margin:8px 0}
.ats-frame.ats-live .ats-hero details pre{max-width:100%;margin:8px 0;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.ats-frame.ats-live .ats-hero details[open]{max-height:min(55svh,32rem);overflow:auto;-webkit-overflow-scrolling:touch;scroll-padding-block:8px}
.ats-frame.ats-live .ats-hero details [role='status']:not(:empty){display:block;margin-top:8px;overflow-wrap:anywhere}
.ats-frame.ats-live .ats-hero details button:not([hidden]){margin-top:8px}

/* An opened fallback is no longer pinned, so its extra height cannot cover
   the copy above it. */
.ats-frame.ats-live .ats-hero .ats-action:has(details[open]){position:static}

/* Short viewports: landscape phones and keyboard-reduced viewports release
   the sticky action. The em query rises with enlarged browser text
   (40em = 640px at the default 16px text size). */
@media (max-height:640px), (max-height:40em){
.ats-frame.ats-live .ats-hero .ats-action{position:static}
.ats-frame.ats-live .ats-hero details[open]{max-height:min(70svh,32rem)}
}

/* Enlarged text can make the sticky action taller than the free space above
   the copy. The browser script sets data-action-static in that case so the
   page scrolls normally instead of the action covering the heading. */
.ats-frame.ats-live[data-action-static] .ats-hero .ats-action{position:static}
`;
