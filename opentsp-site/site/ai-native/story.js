// The page includes the complete answer for readers without JavaScript.
// Play only on request. The display interval is independent of the FPGA clock.
function enableReplay({ prompt, output_ids: ids, pieces }) {
  const panel = document.querySelector('#replay');
  const controls = panel.querySelector('.transport');
  const button = controls.querySelector('button');
  const slider = controls.querySelector('input');
  const counter = controls.querySelector('output');
  const sequence = panel.querySelector('#ids');
  const continuation = panel.querySelector('#continuation');
  const path = button.querySelector('path');
  const play = path.getAttribute('d');
  let timer;

  function stop() {
    clearInterval(timer);
    timer = undefined;
    panel.classList.remove('playing');
    path.setAttribute('d', play);
    button.querySelector('span').textContent = slider.valueAsNumber === ids.length ? 'Replay' : 'Play';
  }

  function show(count) {
    slider.value = count;
    continuation.textContent = pieces.slice(0, count).join('');
    sequence.textContent = count ? ids.slice(0, count).join(' ') : '—';
    counter.value = `${count} / ${ids.length}`;
    const description = count ? `Token ${count} of ${ids.length}, ID ${ids[count - 1]}, ${pieces[count - 1]}` : 'Prompt only';
    slider.setAttribute('aria-valuetext', description);
    if (count === ids.length) stop();
  }

  button.addEventListener('click', () => {
    if (timer !== undefined) return stop();
    if (slider.valueAsNumber === ids.length) show(0);
    panel.classList.add('playing');
    path.setAttribute('d', 'M3 1h4v14H3ZM10 1h4v14h-4Z');
    button.querySelector('span').textContent = 'Pause';
    timer = setInterval(() => show(slider.valueAsNumber + 1), 550);
  });
  slider.addEventListener('input', () => {
    stop();
    show(slider.valueAsNumber);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
  });

  panel.querySelector('#prompt').textContent = prompt;
  slider.max = ids.length;
  show(ids.length);
  controls.hidden = false;
  // Keep the slider in place when the text wraps across several lines.
  for (const line of panel.querySelectorAll('.output, .token-ids')) {
    line.dataset.full = line.textContent;
  }
}

async function start() {
  const response = await fetch('run.json');
  if (!response.ok) return;
  const { example } = await response.json();
  enableReplay(example);
}

start().catch(() => {
  // A reader opening a local copy can still read the recorded output.
});
