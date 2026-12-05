# TexBaked · CubeForge

Transforma as texturas PBR do Substance Painter (BaseColor, Normal, Roughness, Metallic, AO, Emissive) em **uma textura só**, com luz, sombra, oclusão e luz rebatida assadas. Feito para o AssaultCube, que não tem PBR.

Roda no navegador, na GPU (WebGL 2). Não precisa de servidor: é um site estático.

## Novidades da v2
- **Ray tracing na GPU** (BVH em textura): cada pixel do mapa de luz dispara raios de verdade; bake **progressivo** (fica mais limpo enquanto você olha) com **anti-ruído** guiado pela geometria. Luz indireta guardada em harmônicos esféricos L1, então o normal map continua respondendo à luz.
- **HDRI** (5 inclusos, Poly Haven CC0, ou o seu .hdr/.exr), com giro, intensidade e fundo.
- **Luzes**: até 6, dos tipos ponto, **spot** e **retangular** (área), com sombra macia.
- **Metal de verdade numa textura sem PBR**: câmera virtual (reflexo e brilho do ângulo do jogador), Fresnel, reflexo de estúdio (cromado), brilho nas bordas e cavidades pela curvatura.
- **Pincel de luz** (clarear/escurecer pintando no 3D), **Comparar** (cortina PBR × resultado), **cenas de luz** salvas.
- **Projetos .texbaked** (zip com modelo, texturas, luz, pintura, histórico de versões e desfazer), **salvamento automático** no navegador e "Continuar de onde parou"; Ctrl+S, Ctrl+O, Ctrl+Z/Ctrl+Y.

## Bake igual à prévia PBR + ajustes por mapa (05/12/2026)

**Motor "Igual à prévia PBR"** (em Saída → Motor)
- Desenha a aba PBR direto na UV, com o mesmo material, as mesmas luzes, sombras e ambiente e o mesmo ACES.
- Brilho e reflexo: "Câmera atual" (idêntico desta câmera) ou "De frente".
- Diferença medida contra a prévia: 0,2–2/255 em média.
- UV espelhada ou sobreposta só bate de um lado.

**Ajustes por mapa**
- Base Color: brilho, contraste, saturação, matiz, tingir.
- Metal e Roughness: intensidade e deslocar. Roughness também inverte (gloss).
- Normal: força e convenção.
- Height: relevo somado ao normal map. Height map agora é lido.
- AO: na luz ambiente e na luz direta.
- "Ver só" mostra um canal sozinho em cinza.
- Prévia PBR e bake por ray tracing usam o mesmo código.

**AO calculado (ray tracing):** força e "na luz direta". Também entra na prévia PBR e no bake PBR.

**Luzes**
- Luz de baixo (preenchimento sem sombra).
- "Projeta sombra" no sol e em cada luz.

**Correções**
- Metal escuro na prévia PBR: o ambiente agora tem força total, com degradê e caixas de estúdio.
- Luzes sem uso ocupavam unidades de textura: com o AO map isso zerava a luz ambiente.
- Convenção do normal map decidida a cada importação: nome do arquivo > detector > OpenGL.

## Remesh guiado pela forma (03/12/2026)
Novo método do Auto Remesh, no espírito do Instant Meshes. Fica ao lado do método em grade, que continua melhor para objetos duros.
- **Domínio:** pele de fora da referência, sem membrana entre peças próximas (coxas, dedos).
- **Tamanho por vértice:** curvatura + pintura de densidade (Shift pinta menos), normalizado para o alvo de quads.
- **Campo de direção 4-RoSy:** liso, puxado pela curvatura, pelas quinas, pelas curvas-guia e pelo plano de simetria. Hierarquia de vértices juntados aos pares.
- **Campo de posição:** grade local; extração por deslocamento inteiro entre vizinhos.
- **Limpeza:** um vizinho por direção da cruz, pares de triângulos viram quad, faces "no ar" saem.
- **Saída:** Catmull-Clark no fim (alvos a partir de 1.600 quads).
- **Resultado:** cabeça do Lee com 3.000 quads tem cerca de 185 polos (a grade dava 361), com loops em volta de pescoço, crânio, boca e olhos.

## Novidades (03/12/2026): teste com personagens
Retopologia de personagem para animação (corpo do Xbot e cabeça escaneada do Lee Perry-Smith), UV e bake de ponta a ponta. O que quebrou no teste e foi corrigido:
- **Auto Remesh em scan com casca dupla:** o rosto do scan tem uma "máscara" fechada por cima da cabeça; o remesh ia parar na parede de dentro. Agora o sólido é preenchido a partir de fora (vazio fechado vira sólido; malha aberta cai no voto antigo) e os vértices grudam na pele de fora (raio pela normal da malha nova, não "o mais perto").
- **Retopo escondida pela referência:** quad plano sobre superfície curva fica abaixo da pele; o desenho agora sobe proporcional à aresta (como o "surface offset" do Quad Draw).
- **Manter loops desenhados + remesh:** olhos e boca perto um do outro viravam um buraco só. A folga diminui até separar, buraco em "gravata-borboleta" e ilhas soltas são limpos, cada peça costura na sua borda externa (pareamento global) e furos que sobram fecham com Grid Fill. Aberturas (olho, boca) ficam abertas.
- **Bridge entre laços de tamanhos diferentes:** sentido decidido pelo giro em volta da normal, não pelo vizinho.
- **Low sem normais:** OBJ da retopologia agora sai com normais suaves (antes o bake ficava facetado, cada quad de um tom); OBJ sem `vn` em geral é suavizado com quina viva acima de 60°.
- **UV de personagem:** braços, pernas, tronco e pescoço de quads viram tubos pela topologia (anéis de quads), com costura em coluna contínua no lado escondido e retângulo reto. Ilha dobrada no ombro/quadril é reaberta na hora.
- **Simetria:** detecção com folga crescente (retopo à mão não é exata), espelhamento só de ilhas inteiras e só automático em simetria exata; se os lados não têm a mesma topologia, avisa e não mexe.
- **Bake high → low:** alcance da gaiola automático (meia aresta da low), cor do high transferida (com botão "⇅ Inverter V" para GLB que traz UV no padrão do OBJ, como o Lee).

## Novidades (02/12/2026)
- **Editor de UV** (botão UV): cortar/tirar costura, costurar (weld), aresta gêmea destacada, ilhas coloridas, abertura inteligente com detecção de cilindros (costura escondida do lado oposto à câmera), retificar (cilindro → retângulo na proporção real), densidade de texel igual, importância por ilha na organização (MaxRects), laço de arestas, esticamento, triângulos → quads, exportar OBJ.
  - **Costuras escondidas:** calcula de onde o jogador vê o modelo (no chão, na altura do olho, no alto, encostado na parede) com oclusão por raio e põe as costuras onde ninguém olha. Vista "Visível" mostra o mapa de calor.
  - **Espelhar para economizar:** detecta simetria (X/Y/Z) e faz uma metade usar a UV da outra; as faces espelhadas seguem a líder em qualquer edição.
  - **Abertura que junta ilhas:** depois de cortar por ângulo, junta regiões vizinhas enquanto a abertura (LSCM) continuar com pouca distorção ("Juntar ilhas": pouco ↔ muito), tapa buracos de malha ruidosa e organiza pelo formato da ilha (não só pela caixa). Cada material é organizado no seu próprio quadrado.
  - **Modelos de verdade:** GLB/glTF com V convertido (o glTF guarda de cima para baixo), ilhas em outro quadrado (UDIM) trazidas para o 0–1, texturas PBR de dentro do GLB usadas sozinhas, modelo sem UV abre direto no editor com uma UV automática, aviso de high poly acima de 20 mil triângulos, nomes curtos de textura (_A, _M, _R, _N).
  - **Detector de problemas:** fora do quadrado, sobreposição, ilha virada, dobrada, faces sem área, ilhas minúsculas, densidade desigual, margem curta, pouco uso da textura e costura bem à vista — cada um com Mostrar e Consertar, mais Consertar tudo.
- **Estilos de bake**: realista, pintado à mão, toon e retrô 2000s (instantâneos).
- **High poly → low poly**: projeção com gaiola, sombra/AO calculados na geometria detalhada e normal map do high.
- **Prévia no mapa** (botão MAPA): lê `.cgz` do AssaultCube, calcula a luz igual ao jogo (raios das luzes, ambiente, filtro mediano, overbright 2×) e coloca o modelo com a luz do lugar; visão do jogador.

## O que ele faz
- **Sol** com sombra projetada (macia ou dura) de uma parte do modelo na outra.
- **Céu + oclusão**: luz ambiente com cor de céu e de chão; cantos, frestas e o lado de dentro escurecem.
- **Luz rebatida (GI)**: a luz quica entre as partes (2 rebatidas na qualidade Boa/Máxima), com filtro que respeita a geometria.
- **Luzes pontuais** (até 3) com sombra macia, posicionadas arrastando no 3D.
- Normal map (OpenGL ou DirectX), rugosidade e metal viram brilho falso; AO do Painter; emissivo.
- Vários materiais (texture sets) = várias texturas de saída. OBJ, FBX e GLB.
- Saída PNG/JPG de 256 a 4096, com margem (padding) para não aparecer costura.
- Prévia ao vivo, vista PBR, vista 2D com as linhas da UV e simulação da luz do mapa do AC.
- **Link com o Painter** (`public/plugin/texbaked_link.py`): cada Ctrl+S no Painter manda texturas e modelo para o TexBaked, que refaz o bake sozinho e pode salvar o resultado direto numa pasta.

## Estrutura
- `public/` – o site (abre `index.html`). `js/baker.js` é o motor de bake; `js/model.js` lê os modelos; `js/viewport.js` é a vista 3D/2D; `js/main.js` é a interface.
- `public/vendor/three/` – three.js r187 (MIT), sem etapa de build.
- `public/demo/` – caixa de exemplo (gerada por `tools/make_demo.py`).
- `public/plugin/texbaked_link.py` – plugin do Substance 3D Painter.
- `wrangler.jsonc` – publicação na Cloudflare (Worker só com arquivos estáticos).

## Rodar no computador
```
cd public && python -m http.server 8080
```
e abra http://localhost:8080

## Publicar na Cloudflare
Painel da Cloudflare → Workers & Pages → Create → Import a repository → `texbaked`. Deixe o build command vazio; o deploy usa `npx wrangler deploy` com o `wrangler.jsonc`. Depois, em Settings → Domains & Routes, adicione o domínio (ex.: `texbaked.kayquedeleon.app`). Se usar outro endereço, troque `APP_URL` no plugin ou no campo “Endereço do TexBaked” do painel do plugin.

## Plugin do Painter
Copie `texbaked_link.py` para `Documentos/Adobe/Adobe Substance 3D Painter/python/plugins/`, recarregue os plugins (menu Python) e ative *texbaked_link*. O painel **TexBaked Link** aparece no menu Window. O servidor do plugin escuta só em `127.0.0.1` (portas 47800–47805) e só aceita o site do TexBaked e `localhost`.

Teste do servidor sem Painter: `python texbaked_link.py PASTA_COM_TEXTURAS PASTA_DE_SAIDA` e abra o TexBaked com `?link=47800`.

## Licenças
three.js: MIT. Fontes Teko e Barlow Semi Condensed: SIL OFL (`public/assets/fonts`). Código do TexBaked © Kayque Deleon / CubeForge.

### Retopologia (aba RETOPO)
- **Referência:** o modelo carregado, o high poly ou qualquer OBJ/FBX/GLB.
- **Desenhar (quad draw):** clique na superfície põe pontos; 4 pontos = 1 quad; reaproveita pontos existentes; F com 3 pontos = triângulo; Ctrl+arrastar uma borda estende a faixa; arrastar ponto move grudado na superfície (soltar em cima de outro solda); Shift+clique apaga.
- **Anel:** arraste uma linha atravessando braço/cano/perna → corte da referência por plano vira um anel com N pontos (roda do mouse durante o arraste muda N; o slider refaz o último anel). **Ponte automática** liga cada anel novo no anterior com anéis no meio grudados na superfície. Tampar ponta (contagem par = só quads).
- **Relaxar:** pincel que regulariza os quads sem sair da superfície.
- **Remesh automático:** só quads (surface nets numa grade alinhada aos eixos principais do modelo + Catmull-Clark + relaxar grudado na superfície); fluxo Bruto/Bom/Liso.
- **Simetria** X/Y/Z, raio-X, desfazer, baixar OBJ e **Usar no bake**: a retopologia vira o modelo (abre direto na UV com abertura automática) e a referência vira o high poly.
