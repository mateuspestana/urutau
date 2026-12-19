# Histórico de mudanças

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/); as versões seguem o [Versionamento Semântico](https://semver.org/lang/pt-BR/).

## [Não lançado]

## [0.24.0] - 2026-12-19

### Primeiros passos e estação virtual

- Roteiro inicial no painel e demonstração com espectro e passagem simulada em ?demo=1. Documentação em cinco idiomas e teste de navegação em Chromium.

## [0.23.0] - 2026-12-19

### Prioridades e conflitos da agenda

- A agenda sinaliza o receptor separado de ADS-B, mostra sobreposições e simula conflitos nas próximas 48 h antes de salvar uma tarefa. Prioridade configurável de 0 a 4, preservando os padrões anteriores.

## [0.22.0] - 2026-12-19

### Experimentos de recepção

- Estudos retrospectivos de 1 a 168 horas com antena, notas, posições, alcance, RSSI, quedas USB, capturas com imagens e ruído. Dados locais em experiments.db, seleção comparativa, CSV e impressão.

## [0.21.0] - 2026-12-19

### Histórico dos decodificadores

- AIS, APRS, sondas e sensores mostram séries por dispositivo, com janela de 1, 24 ou 168 horas, até 500 amostras e aviso visual de limite superior no painel aberto.

## [0.20.0] - 2026-12-19

### Monitor de rádio

- Salve canais da banda ativa e percorra-os a cada 10 s enquanto a aba estiver em primeiro plano. Mudanças de sessão ou tarefas da agenda bloqueiam a próxima sintonia. Squelch na reprodução, download dos últimos 30 s e busca e reprodução de gravações.

## [0.19.0] - 2026-12-19

### Análise de espectro

- Ampliação e deslocamento, dois marcadores por clique com diferença em kHz, varredura anterior, máximos, mínimos e CSV. Ocupação é a fração das últimas 60 varreduras compatíveis pelo menos 8 dB acima da mediana de cada uma.

## [0.18.0] - 2026-12-19

### Comparação Meteor

- Compare duas capturas com SNR por tempo relativo, ganho, sincronismo e imagens. O painel mede o desvio de ruído com pelo menos cinco outras capturas do mesmo satélite e ganho. A matriz por azimute e elevação indica sincronismo e amostras.

## [0.17.0] - 2026-12-19

### Análise de cobertura

- Diagrama polar interativo com medições por azimute, contorno suavizado, referência salva no navegador e alcance e RSSI por altitude nas últimas 24 h.

## [0.16.0] - 2026-12-19

### Replay de aeronaves e mapa da Torre

- Em Registro, reveja até 60 minutos ou 20 mil posições com controle de velocidade, densidade e perfil de altitude. Selecione aeronaves no mapa opcional da Torre.

## [0.15.0] - 2026-12-19

### Séries temporais e eventos

- Gráficos locais de 24, 48 e 168 horas. A consulta distingue lacunas de medições. Lista pesquisável de eventos da estação e alertas recentes.

## [0.14.0] - 2026-12-19

### Navegação móvel

- Barra inferior com busca, escala compacta inicial em celulares e modo de mapa em tela cheia com ajuste automático ao tamanho da janela.

## [0.13.0] - 2026-12-19

### Navegação e visão geral

- Barra lateral recolhível, pesquisa de módulos com Ctrl+K, escala compacta opcional e gráfico horário de tráfego, distância e RSSI.

## [0.12.0] - 2026-12-19

### Desempenho e telemetria

- ADS-B e Torre compartilham o fluxo SSE com fallback HTTP. O registro reutiliza a coleta do ultrafeeder.
- Resumos leves de alcance e visão geral, telemetria horária de até sete dias, módulos e idiomas sob demanda.
- O índice em positions(ts) é criado na primeira inicialização. Em bancos grandes, aguarde a conclusão.

## [0.11.1] - 2026-12-19

- O painel indica recuperação e desconexão USB. Em dual, recuperar ADS-B preserva o outro receptor.
- Versões sincronizadas e verificadas no CI. Pré-lançamentos não atualizam a imagem latest.

### Adicionado

- **Recuperação automática do dongle quando o USB cai** (`api/app/usbrecover.py`). Ao detectar a queda, espera 5 s, confere o dongle e, se ele não responde, faz o reset de porta (`USBDEVFS_RESET`, o mesmo do `usbreset`). Se falhar, repete mais 2 vezes; depois disso o dongle é tratado como desconectado (`last_error` e evento `usb` no histórico). Dando certo, volta ao último modo (no ADS-B, reinicia o ultrafeeder). Sinais de queda: o processo do modo morre com `Library error -4/-5`, `failed with -4/-5/-7/-71` ou `No supported devices found`, ou o dongle some de `/sys/bus/usb`. O estado aparece em `usb_recovery` no `GET /api/status`.
- **Helper opcional no host** (`host/`) para o caso em que o kernel já largou o dongle (`device not accepting address`, `error -71`) e não há nó para resetar. O container não escreve em `/sys`; então a API pede em `/run/urutau` e um serviço root do systemd desliga e religa a porta (`disable` em `/sys/bus/usb/devices/*/usbN-portM`). O helper só age em porta vazia ou com RTL-SDR. Instalar: `host/install-usb-helper.sh` (sudo) e `docker compose up -d api`; remover: `--remove`. Sem o helper, a API só espera o kernel enumerar de novo; sem isso, só reconectando o cabo.

## [0.11.0] - 2026-12-08

### Adicionado

- Satélites: **previsão de 2, 7 ou 14 dias** (`GET /api/sat/passes?hours=`, até 336 h), com a lista agrupada por dia e uma visão de **calendário** (uma linha por dia, cada passagem com a elevação máxima, mais escura quanto mais alta). Acima de 7 dias a tela avisa que o horário pode errar alguns minutos, e avisa também quando o TLE em uso tem mais de 3 dias (a resposta traz a época de cada TLE em `tle_epochs`).
- Captura: cada ponto do trajeto guarda também o **SNR**; o `capture.json` guarda a geometria prevista da passagem (`pass`), a época do TLE e um **piso de ruído** medido com 3 s de `rtl_power` em 137,4–138,4 MHz logo antes do SatDump, com o ganho da passagem (`noise_db`, `noise_p10`; desliga com `sat_noise_probe`).
- Galeria: **Detalhes** de cada captura (`GET /api/sat/captures/{dir}`), com arco previsto e pontos registrados no gráfico do céu, gráficos de SNR e de elevação no tempo com as faixas onde o decodificador travou, fração do trajeto travada, elevações em que travou, piso de ruído, imagens com produto, dimensões e tamanho, e o tamanho do `.cadu`. A linha de cada captura mostra elevação máxima, % do trajeto travado e ruído; capturas antigas ganham esses números a partir do trajeto gravado.
- **Estatísticas das capturas** (`GET /api/sat/stats`): taxa de imagem e de travamento por faixa de elevação máxima, satélite, ganho e pipeline, menor elevação com imagem e em que travou, piso de ruído médio, capturas por dia, melhores passagens e uma sugestão de elevação mínima tirada do próprio histórico. **Exportar histórico (CSV)** em `GET /api/sat/stats.csv`.

### Corrigido

- O visualizador de imagens da galeria ficava por baixo do cabeçalho fixo; agora abre por cima de tudo.

## [0.10.1] - 2026-12-08

### Adicionado

- Satélites e SSTV: campo **Mostrar passagens acima de (°)** com botão Salvar, que filtra a lista de passagens pela elevação máxima (`sat_list_min_el` e `sstv_list_min_el`, padrão 5°, mínimo 5°). O subtítulo da lista mostra o valor em uso. Só muda a lista; o que a agenda grava continua sendo decidido pela elevação mínima.

### Corrigido

- Satélites: a **elevação mínima** de gravação e o ganho agora têm botão **Salvar**. Antes só iam para a config quando a captura automática era ligada/desligada ou o pipeline trocado, e a mudança parecia não ficar salva. Satélites e SSTV mostram "alterado, não salvo" quando o campo difere do valor gravado.

## [0.10.0] - 2026-12-07

### Adicionado

- **SSTV da ISS.** Nova subaba **SSTV (ISS)** em Decodificadores. A API lê a programação de eventos SSTV publicada em [ariss.org](https://www.ariss.org/upcoming-sstv-events.html) (cache de 6 h em `/data/sstv_events.json`), junta os avisos da mesma série e separa os confirmados dos que ainda estão a confirmar. Frequência, modo e satélite vêm de cada anúncio: hoje 437,550 MHz em Robot 36, e o RS-38S (NORAD 57189) também funciona. Também é possível cadastrar eventos à mão (`sstv_manual_events`).
- Agenda: as passagens do satélite durante cada evento confirmado, acima da elevação mínima (`sstv_min_el`, 15°) e com céu livre suficiente pelos obstáculos cadastrados (`sstv_min_clear_s`, 60 s), viram capturas automáticas (`sstv_auto`, ligada por padrão). O SSTV tem prioridade sobre o Meteor e pausa uma captura em curso, que é retomada depois.
- Captura: `rtl_fm` em FM largo (o Doppler de ±10 kHz em 437 MHz vira DC e sai no `-E dc`) → `sox` a 12 kHz → decodificador `urutau-sstv`, escrito em Rust sobre o crate [slowrx](https://github.com/jasonherald/slowrx.rs), que reconhece o modo pelo cabeçalho VIS (Robot, PD, Scottie e Martin). O painel mostra o modo detectado e o progresso da imagem (o decodificador junta a imagem inteira antes de montá-la, para corrigir a inclinação), e o botão **Ouvir** toca o áudio. Se a passagem acaba no meio de uma imagem, a parte recebida é guardada, com o resto em preto.
- Galeria SSTV em `/data/sstv`, com o áudio gravado (WAV), ZIP, **Reprocessar** (decodifica o WAV de novo com o `slowrx-cli`) e Apagar. Endpoints `GET /api/sstv/events`, `/api/sstv/captures`, `/api/sstv/file/…`, `/api/sstv/thumb/…`, `/api/sstv/captures/{dir}/zip`, `POST …/reprocess` e `DELETE /api/sstv/captures/{dir}`.
- Visão geral mostra a próxima passagem SSTV quando há evento; a Agenda ganhou a cor do SSTV.

### Alterado

- Prioridades da agenda: única 0, **SSTV 1**, satélite 2, radiossonda 3, recorrente 4.
- A ISS na lista de passagens agora indica 437,550 MHz e aponta para a aba SSTV.

## [0.9.0] - 2026-12-06

### Adicionado

- Satélites: **imagem projetada no mapa da região**. Os compostos MSA, AVHRR 221 e MSU-MR 124 saem também reprojetados numa equiretangular centrada na estação (±25° de longitude, ±22° de latitude, ~1,4 km/px), com contorno do mapa. Opção `sat_project`, ligada por padrão.
- Satélites: **linhas perdidas preenchidas**. O SatDump gera também a pasta "MSU-MR (Filled)", com as quedas curtas de sinal interpoladas; o original continua lá. Opção `sat_fill_missing`, ligada por padrão.
- Galeria: **Baixar tudo (ZIP)** com as imagens e os metadados da captura, e **Reprocessar**, que refaz as imagens a partir do `.cadu` gravado com as opções atuais (`GET /api/sat/captures/{dir}/zip`, `POST /api/sat/captures/{dir}/reprocess`).
- Galeria: nomes legíveis (composto · projetada / corrigida / com mapa · preenchida) e ordem com as projetadas primeiro.

### Corrigido

- O SatDump perdia as órbitas (TLE) quando o container da API era recriado e não conseguia baixá-las de novo do CelesTrak; sem elas, as imagens saíam sem mapa e sem georreferência. A API passa a gravar para ele as órbitas que já mantém.
- Galeria: as miniaturas herdavam a altura fixa dos botões e apareciam como uma faixa de 34 px, sem o nome da imagem.
- Miniaturas de imagens com transparência (as projetadas) saíam pretas; agora são recortadas na faixa de dados, sobre fundo branco.

## [0.8.1] - 2026-12-06

### Corrigido

- Captura de satélite iniciada pelo botão **Capturar**: ao fim da passagem o dongle ficava livre e o ADS-B continuava desligado até alguém trocar de modo. Agora ele volta ao último modo escolhido (as capturas da agenda já voltavam).
- `GET /api/sat/now` falhava com erro 500 (`numpy.bool` não serializa), e o gráfico do céu não mostrava a posição ao vivo do satélite.

## [0.8.0] - 2026-12-06

### Adicionado

- Satélites: **obstáculos no horizonte**. Cada obstáculo é um setor de azimute tapado até certa elevação (`60-120:40` = prédio a leste cobrindo o céu até 40°). As passagens ganham a coluna **Céu livre**, que conta o tempo acima de 10° e fora dos obstáculos. Com obstáculos definidos, a agenda pula as passagens com menos céu livre que o mínimo (`sat_min_clear_s`, 2 min por padrão), e a Visão geral deixa de anunciá-las como próximo Meteor.
- Satélites: cada captura grava em `capture.json` (`sky_track`) o azimute e a elevação do satélite em cada linha de status do decodificador, com ou sem sincronismo. O gráfico do céu mostra esses pontos acumulados (verde: travou; vermelho: sem travar) e a sombra dos obstáculos.
- Endpoint `GET /api/sat/sky-quality` com os pontos e a taxa de sincronismo por setor de 30° e faixa de elevação.

## [0.7.1] - 2026-12-06

### Corrigido

- Captura de satélite: passagens Meteor que travavam o sinal terminavam com veredito "travou, sem imagem", mesmo com o `.cadu` gravado. O SatDump ao vivo só roda a demodulação e o decodificador (o `live_cfg` do pipeline). As imagens MSU-MR saem de uma etapa seguinte, que só roda com `--finish_processing`, e a API não passava essa opção. Agora passa, e a agenda dá 3 min de folga depois do fim da passagem para essa etapa terminar.
- Rede de segurança: se uma captura termina sem imagem mas com `.cadu`, a API roda o SatDump offline sobre o arquivo antes de dar o veredito.

## [0.7.0] - 2026-11-16

### Adicionado

- Estudo de alcance: o contorno pode ser exibido **suave**, **bruto** ou **os dois** (o bruto aparece tracejado, em azul), e a suavização é ajustável na aba Alcance: mediana, gaussiana e tamanho máximo dos buracos preenchidos. A escolha vale também para o mapa da aba ADS-B.

### Alterado

- A suavização padrão ficou mais fiel: mediana de ±4° (antes ±8°) e gaussiana de σ 2° (antes σ 3°). Antes, aeronaves que subiam em azimute fixo, vistas a 30–40 km, eram achatadas pelo filtro e ficavam fora do contorno.

## [0.6.1] - 2026-11-16

### Corrigido

- Captura de satélite: as estatísticas ao vivo (SNR, sincronismo, veredito) nunca eram atualizadas. O log do SatDump chega pelo stderr e o gancho que o lia tentava trocar o `append` de uma `deque`, o que o Python não permite; a primeira tentativa de captura de cada partida da API falhava com `'collections.deque' object attribute 'append' is read-only` e as seguintes rodavam sem estatísticas. O gancho agora é parte da própria fila do log.

## [0.6.0] - 2026-11-16

### Adicionado

- Torre com um dongle só: a opção **Alternar ADS-B e ACARS** (desligada por padrão) passa alguns segundos no ACARS quando há aeronave com sinal forte e volta ao ADS-B. O padrão é 3 min de ADS-B e 60 s de ACARS, com sinal mínimo de -30 dBFS; os três valores são ajustáveis na aba Torre, que mostra a fase atual, o tempo até a próxima troca, as mensagens captadas na última janela e quanto o ADS-B levou para voltar.
- O ciclo fica em pausa quando a pessoa troca de modo, quando a agenda assume o receptor (satélite e radiossonda têm prioridade e tomam o ACARS do ciclo) e com dois dongles.
- Endpoint `GET /api/tower/cycle` com o estado do ciclo.

## [0.5.2] - 2026-11-16

### Corrigido

- ACARS falhava com o código -4 em alguns computadores: o `acarsdec` era compilado com as instruções da máquina de build (`-march=native`) e encerrava com "Illegal instruction" em CPUs diferentes. Agora ele é compilado para a arquitetura genérica.

## [0.5.1] - 2026-11-16

### Corrigido

- Com [ufw-docker](https://github.com/chaifeng/ufw-docker), o instalador (acesso pela rede / Tailscale) libera a faixa `100.64.0.0/10` em `DOCKER-USER`. Antes só as redes locais privadas passavam: o painel abria na LAN e ficava inacessível por outros nós Tailscale.

## [0.5.0] - 2026-11-16

### Adicionado

- Aba Torre: consola ADS-B + ACARS/VDL2 sem mapa (tráfego, seleção cruzada com datalink, feed ao vivo).
- No estudo de alcance, o contorno, os pontos verdes (apareceu) e os vermelhos (sumiu) ligam e desligam cada um por si no mapa.

## [0.4.0] - 2026-11-16

### Adicionado

- PWA: manifesto, service worker (casco offline; nunca cacheia `/api/`) e instalação no celular em HTTPS ou `localhost`.
- Exportação genérica CSV/JSONL de todos os conjuntos; retenção configurável; painel Dados em Config. Parquet fora da API — converter com DuckDB no host.
- Aviso de nova versão desligado por padrão (`update_check`): se ligado, consulta o GitHub Releases uma vez por dia (`User-Agent: urutau-update-check`); nunca atualiza sozinho.

## [0.3.0] - 2026-11-16

### Adicionado

- Dois dongles (`URUTAU_ADSB_SERIAL` / `URUTAU_SDR_SERIAL`): ADS-B permanente no ultrafeeder e os demais modos no segundo receptor. Não validado em hardware.
- Alertas só no navegador: sino, toast e título da aba; a API Notification é bônus (sem Telegram nem e-mail).
- Cache de blocos de mapa em `/api/tiles` (o navegador não fala com a Esri); camada offline PMTiles; Leaflet embutido no relatório de alcance.
- SkyPlot polar das passagens e galeria de capturas com miniaturas.

## [0.2.0] - 2026-11-16

### Adicionado

- Senha do painel (`URUTAU_PASSWORD` / `URUTAU_VIEW_PASSWORD`): papéis admin e visitante; autenticação desligada se nenhuma senha estiver definida. A API passa a escutar só em `127.0.0.1:8000`; o tar1090 e os gráficos ficam atrás da mesma sessão na porta `:8089` via nginx do painel. O instalador pergunta as senhas nas opções de acesso pela rede.
- Captura de satélite: veredito por passagem (imagem ok, sinal fraco, sem sinal, interrompida, travou sem imagem), SNR ao vivo e médio, pipeline LRPT automático (72k → 80k se preciso) e remoção de capturas vazias.
- Agenda unificada: satélites, radiossondas e entradas próprias na mesma linha do tempo; satélite preempta sonda e a devolve se a janela ainda estiver aberta; gravação de áudio em WAV no servidor.
- Aba Saúde: diagnóstico do receptor e da antena, avisos e medição de piso de ruído por faixa para comparar antenas.

### Corrigido

- O log e o SNR de uma captura de satélite não “herdam” mais valores de passagens anteriores.
- Uma janela de radiossonda deixa de bloquear passagens Meteor: o satélite preempta a sonda e a sonda retoma depois, se a janela ainda estiver aberta.

## [0.1.6] - 2026-11-15

### Corrigido

- Sensores ISM: o rtl_433 emite um JSON a cada troca de frequência (hop) sem campo `model`; a API tratava isso como sensor `?` e poluía a lista. Esses eventos de hop passam a ser ignorados.

## [0.1.5] - 2026-11-15

### Documentação

- Orientações no README para citar a versão utilizada e incluir seu DOI do Zenodo.

## [0.1.4] - 2026-11-14

### Corrigido

- A agenda não devolvia o receptor ao modo anterior quando a captura de satélite (ou a busca de radiossondas) terminava sozinha: o fim natural do processo era confundido com uma troca de modo feita pela pessoa, e a estação ficava parada em modo livre até alguém religar o ADS-B.

## [0.1.3] - 2026-11-14

### Adicionado

- Acesso pela rede local e pelo Tailscale: o instalador oferece três opções (só esta máquina, rede local e Tailscale, só Tailscale), gravadas em `URUTAU_BIND`.
- Os links para o tar1090 e para os gráficos seguem o endereço pelo qual o painel foi aberto, em vez de apontar sempre para `localhost`.

## [0.1.2] - 2026-11-14

Primeira versão pública.

### Recepção

- **ADS-B:** mapa no estilo do tar1090, com detalhes, trilhas, fotos, alerta de emergência e tabela ordenável.
- **Registro de aeronaves:** banco SQLite com uma linha por passagem, exportação em CSV e trilhas no mapa.
- **Estudo de alcance:** 360 setores, contorno suavizado e relatório HTML autônomo.
- **Rádio:** FM com RDS e banda aeronáutica em AM, com monitor visual de áudio e gravação em WAV.
- **Espectro:** régua graduada, frequência rotulada em cada pico, cursor de leitura e cascata contínua.
- **Decodificadores:** datalink ACARS e VDL2, navios (AIS), APRS, sensores de 433 MHz (rtl_433) e radiossondas (radiosonde_auto_rx).
- **Satélites Meteor-M:** captura e decodificação (SatDump), com agenda automática de passagens e de janelas de radiossondas.

### Operação

- A API arbitra o uso do receptor e retoma o último modo escolhido após um reinício.
- Instalador `install.sh` para Linux e Raspberry Pi, com verificação do Docker, bloqueio opcional do driver de TV do kernel e configuração da localização.
- Suporte experimental ao Windows por WSL2 e usbipd-win (`install-windows.ps1`).
- Imagens prontas para amd64 e arm64 no GitHub Container Registry.

### Interface

- Painel e instaladores em português, inglês, espanhol, francês e russo, com números e datas no formato de cada idioma.
- Visual inspirado no design de Dieter Rams para a Braun, com escala de sintonia, temas claro e escuro e layout responsivo.

### Privacidade

- O painel fica restrito a `127.0.0.1` por padrão; o acesso pela rede local é opcional.
- Sem envio de dados a redes de rastreamento nem ao SondeHub; fontes distribuídas com o software.
- A localização da antena é opcional e fica apenas no `.env` e no volume local.

[0.7.0]: https://github.com/mateuspestana/urutau/releases/tag/v0.7.0
[0.6.1]: https://github.com/mateuspestana/urutau/releases/tag/v0.6.1
[0.6.0]: https://github.com/mateuspestana/urutau/releases/tag/v0.6.0
[0.5.2]: https://github.com/mateuspestana/urutau/releases/tag/v0.5.2
[0.5.1]: https://github.com/mateuspestana/urutau/releases/tag/v0.5.1
[0.5.0]: https://github.com/mateuspestana/urutau/releases/tag/v0.5.0
[0.4.0]: https://github.com/mateuspestana/urutau/releases/tag/v0.4.0
[0.3.0]: https://github.com/mateuspestana/urutau/releases/tag/v0.3.0
[0.2.0]: https://github.com/mateuspestana/urutau/releases/tag/v0.2.0
[0.1.6]: https://github.com/mateuspestana/urutau/releases/tag/v0.1.6
[0.1.5]: https://github.com/mateuspestana/urutau/releases/tag/v0.1.5
[0.1.4]: https://github.com/mateuspestana/urutau/releases/tag/v0.1.4
[0.1.3]: https://github.com/mateuspestana/urutau/releases/tag/v0.1.3
[0.1.2]: https://github.com/mateuspestana/urutau/releases/tag/v0.1.2
