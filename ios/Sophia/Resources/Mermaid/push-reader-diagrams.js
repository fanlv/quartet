const pushDiagramPalettes = {
  light: {
    background: '#ffffff', primaryColor: '#edf9f0', primaryTextColor: '#142019', primaryBorderColor: '#72bd87',
    secondaryColor: '#f3f7f4', secondaryTextColor: '#29362d', secondaryBorderColor: '#a8b6ac',
    tertiaryColor: '#f8fbf8', tertiaryTextColor: '#29362d', tertiaryBorderColor: '#cdd9d0',
    lineColor: '#5d6c62', edgeLabelBackground: '#ffffff', clusterBkg: '#f8fbf8', clusterBorder: '#cdd9d0',
    noteBkgColor: '#fff7e7', noteBorderColor: '#e5bd73', noteTextColor: '#4a3a1f',
  },
  paper: {
    background: '#fbf6e9', primaryColor: '#f1e3ca', primaryTextColor: '#342e25', primaryBorderColor: '#b69668',
    secondaryColor: '#eee5d5', secondaryTextColor: '#473e30', secondaryBorderColor: '#c7b89e',
    tertiaryColor: '#f8f0e3', tertiaryTextColor: '#473e30', tertiaryBorderColor: '#d9cbb7',
    lineColor: '#796b57', edgeLabelBackground: '#fbf6e9', clusterBkg: '#f4eddf', clusterBorder: '#d9cbb7',
    noteBkgColor: '#f6ead0', noteBorderColor: '#c7a26b', noteTextColor: '#473e30',
  },
  dark: {
    darkMode: true, background: '#1a1e25', primaryColor: '#233b32', primaryTextColor: '#f0f3f9', primaryBorderColor: '#67ac89',
    secondaryColor: '#29333e', secondaryTextColor: '#d2d8e1', secondaryBorderColor: '#586578',
    tertiaryColor: '#242a33', tertiaryTextColor: '#d2d8e1', tertiaryBorderColor: '#414b5b',
    lineColor: '#a2adbf', edgeLabelBackground: '#242a33', clusterBkg: '#20262f', clusterBorder: '#414b5b',
    noteBkgColor: '#39312a', noteBorderColor: '#a98f63', noteTextColor: '#f0e2c8',
  },
};

function diagramButton(text, label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.setAttribute('aria-label', label);
  button.title = label;
  button.addEventListener('click', onClick);
  return button;
}

function includeDiagramBounds(svg) {
  const frame = svg.viewBox.baseVal;
  const bounds = svg.getBBox();
  if (bounds.width <= 0 || bounds.height <= 0) return;
  if (bounds.x >= frame.x && bounds.y >= frame.y
    && bounds.x + bounds.width <= frame.x + frame.width && bounds.y + bounds.height <= frame.y + frame.height) return;
  const padding = 12;
  const width = bounds.width + 2 * padding;
  const height = bounds.height + 2 * padding;
  svg.setAttribute('viewBox', `${bounds.x - padding} ${bounds.y - padding} ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
}

async function drawPushDiagram(code, index, labels) {
  const source = code.textContent.trimEnd();
  const original = code.parentElement;
  const figure = document.createElement('figure');
  figure.className = 'mermaid-figure';
  const toolbar = document.createElement('figcaption');
  const title = document.createElement('span');
  title.textContent = 'Mermaid';
  const controls = document.createElement('div');
  controls.className = 'mermaid-controls';
  const canvas = document.createElement('div');
  canvas.className = 'mermaid-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', labels.diagram);
  canvas.textContent = labels.loading;
  toolbar.append(title, controls);
  figure.append(toolbar, canvas);
  original.replaceWith(figure);
  original.hidden = true;
  figure.append(original);

  const zoomButtons = [];
  const showSource = diagramButton('〈/〉', labels.viewSource, () => {
    const sourceVisible = original.hidden;
    original.hidden = !sourceVisible;
    canvas.hidden = sourceVisible;
    for (const button of zoomButtons) button.hidden = sourceVisible;
    const label = sourceVisible ? labels.showDiagram : labels.viewSource;
    showSource.setAttribute('aria-label', label);
    showSource.setAttribute('aria-pressed', String(sourceVisible));
    showSource.title = label;
  });
  showSource.setAttribute('aria-pressed', 'false');
  controls.append(showSource);

  try {
    const { svg } = await globalThis.mermaid.render(`push-reader-diagram-${index}`, source);
    canvas.innerHTML = svg;
    const diagram = canvas.querySelector('svg');
    if (diagram) includeDiagramBounds(diagram);
    const naturalWidth = diagram?.viewBox.baseVal.width;
    if (!naturalWidth) return;
    let zoom = 1;
    let fit = true;
    function resize(scale) {
      zoom = scale;
      diagram.style.width = `${Math.ceil(naturalWidth * zoom)}px`;
      diagram.style.maxWidth = 'none';
      diagram.style.height = 'auto';
    }
    function fitDiagram() {
      fit = true;
      const width = canvas.clientWidth - 32;
      if (width > 0) resize(Math.min(1, width / naturalWidth));
    }
    function step(delta) {
      fit = false;
      resize(Math.min(2, Math.max(.25, zoom + delta)));
    }
    zoomButtons.push(diagramButton('−', labels.zoomOut, () => step(-.25)),
                     diagramButton('+', labels.zoomIn, () => step(.25)),
                     diagramButton('↔', labels.fit, fitDiagram));
    controls.prepend(...zoomButtons);
    fitDiagram();
    new ResizeObserver(() => { if (fit) fitDiagram(); }).observe(canvas);
  } catch (error) {
    const detail = document.createElement('pre');
    detail.className = 'mermaid-error';
    detail.textContent = `${labels.failed}\n\n${error?.stack || String(error)}`;
    canvas.replaceChildren(detail);
    canvas.setAttribute('role', 'alert');
    canvas.removeAttribute('aria-label');
  }
}

globalThis.renderPushReaderDiagrams = async (appearance, labels) => {
  globalThis.mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'base',
    darkMode: appearance === 'dark',
    themeVariables: pushDiagramPalettes[appearance] ?? pushDiagramPalettes.light,
    fontFamily: '-apple-system, "PingFang SC", sans-serif',
    htmlLabels: false,
    flowchart: { curve: 'basis', htmlLabels: false, useMaxWidth: false },
    secure: ['secure', 'securityLevel', 'startOnLoad', 'suppressErrorRendering', 'maxTextSize', 'maxEdges', 'dompurifyConfig', 'htmlLabels'],
    dompurifyConfig: { FORBID_TAGS: ['img', 'image', 'iframe', 'object', 'embed', 'audio', 'video', 'source', 'link', 'script'] },
  });
  const blocks = document.querySelectorAll('article pre > code[class~="language-mermaid" i]');
  for (const [index, code] of blocks.entries()) await drawPushDiagram(code, index, labels);
};
