node-red-contrib-mcprotocol (fork TDI)
======================================

Nós do Node-RED para ler e escrever em CLPs **MITSUBISHI** por Ethernet usando o **MC Protocol (SLMP)**.

Este é um fork do [node-red-contrib-mcprotocol](https://github.com/Steve-Mcl/node-red-contrib-mcprotocol) de Steve-Mcl (versão 1.2.0). Ele corrige falhas de reconexão que, em campo, deixavam CLPs sem leitura até alguém reiniciar o Node-RED, e faz a opção **Octal Input/Output** funcionar para os FX5U (iQ-F).

Os tipos de nó continuam os mesmos (`MC Read`, `MC Write`, `MC Protocol Connection`). Fluxos feitos para o pacote original funcionam sem mudança.

## O que este fork corrige (desde a versão 1.3.0)

| # | Problema no original | Sintoma em campo | Correção |
|---|---|---|---|
| 1 | A reconexão automática nunca ligava: o código comparava `autoConnect` com o texto `"undefined"`. | O CLP cai (rede, desligamento) e não volta a ser lido até reiniciar o Node-RED. | A reconexão automática vem ligada por padrão e tenta de novo a cada 1 s. |
| 2 | Se a conexão caía com uma leitura em andamento, o contador interno `parallelJobsNow` ficava preso. | A conexão volta, mas nenhuma leitura sai mais, e sem mensagem de erro. | O contador é zerado na limpeza da conexão. |
| 3 | `reinitialize` criava uma conexão sem os tratadores de evento e fora do pool. | Depois de um `msg.reinitialize`, o CLP para de ser lido e os nós seguintes abrem uma segunda conexão, recusada pelo CLP. | `reinitialize` troca a conexão dentro do mesmo pool, mantendo os nós e os ouvintes. |
| 4 | Num deploy, a conexão antiga ainda estava fechando quando a nova tentava entrar. | Com CLPs que aceitam uma só conexão MC (FX5U), os nós novos ficavam "not connected". | O socket antigo é liberado na hora; se o CLP recusar mesmo assim, a reconexão automática resolve em ~1 s. Eventos da conexão antiga são ignorados. |
| 5 | A opção **Octal Input/Output** aparecia na tela, mas era ignorada: X e Y eram sempre lidos em hexadecimal. | No FX5U, pedir `X22` lia o **X42** (0x22 = 34). | Com a opção ligada, X e Y usam octal, como no GX Works3 (`X17` = bit 15, `X20` = bit 16). Dígitos 8 e 9 são recusados com erro. A saída JSON também nomeia as chaves em octal. |
| 6 | `MC Read` e `MC Write` sobrescreviam `node.close()`. | O fechamento interno do Node-RED era pulado; o temporizador de timeout e os ouvintes do nó ficavam para trás e se acumulavam a cada deploy parcial. | Os nós usam o evento `close` do Node-RED e removem seus ouvintes da conexão. |

Também foi retirado o `console.error` que cada nó fazia a cada tentativa de reconexão (o pool registra o erro uma vez por conexão).

O comportamento padrão não muda para quem não usa FX5U: com **Octal Input/Output** desligado, X e Y continuam em hexadecimal, como na série Q/L/R.

## Novo na versão 1.4.0: redirecionar a conexão sem deploy

Qualquer `MC Read` ou `MC Write` aceita `msg.redirect` para apontar a conexão para outro host/porta na hora, sem deploy. Isso serve, por exemplo, para trocar um CLP real por um simulador de CLP e voltar depois:

```js
msg.redirect = { host: "127.0.0.1", port: 5114 };   // ou "127.0.0.1:5114"
msg.redirect = null;                                 // volta ao host/porta do nó de conexão
```

- `msg.redirect` pode vir junto com a leitura ou escrita normal. Se o destino mudou, essa mensagem só reconecta: não lê nem escreve nessa vez, e não gera saída. Se o destino já era esse, a mensagem segue normal. Assim dá para mandar o destino em toda leitura periódica, por exemplo num inject com `msg.redirect` vindo do contexto do fluxo, sem reconectar a cada vez. Isso também refaz o redirect depois de um deploy parcial.
- Para só trocar o destino, sem ler, use `msg.topic = "redirect"` com o destino em `msg.payload`.

- Vale para a conexão inteira, ou seja, para todos os nós que usam o mesmo nó de conexão. Basta mandar para um deles.
- A conexão antiga é fechada antes de abrir a nova. Com o FX5U, que aceita uma conexão MC por porta, a vaga do CLP fica livre.
- A reconexão automática continua apontando para o destino redirecionado.
- Dura até o próximo deploy dos nós ou o reinício do Node-RED. Depois disso, a conexão volta ao que está configurado.
- O status dos nós mostra o destino enquanto estiver redirecionado, por exemplo `Good → 127.0.0.1:5114`. Destino inválido (porta fora de 1–65535) segue o tratamento de erro do nó e mantém o destino atual.

## Instalação

Requisitos: Node-RED 2.0 ou mais novo, Node.js 14 ou mais novo.

### Pelo GitHub (recomendado)

Na pasta de usuário do Node-RED (normalmente `~/.node-red`; no Docker, `/data`):

```sh
cd ~/.node-red
npm install github:rodrigodogc/node-red-contrib-mcprotocol#v1.4.0
```

Depois reinicie o Node-RED. A versão fica registrada no `package.json` da pasta, então reinstalações e cópias da pasta mantêm o fork.

### Node-RED em Docker

```sh
docker exec <container> sh -c "cd /data && npm install github:rodrigodogc/node-red-contrib-mcprotocol#v1.4.0"
docker restart <container>
```

A imagem oficial `nodered/node-red` já tem `git`. Se a sua não tiver, use o arquivo da versão:

```sh
docker exec <container> sh -c "cd /data && npm install https://github.com/rodrigodogc/node-red-contrib-mcprotocol/archive/refs/tags/v1.4.0.tar.gz"
```

### Sem internet no servidor

Num computador com o repositório:

```sh
npm pack            # gera node-red-contrib-mcprotocol-1.4.0.tgz
```

Copie o `.tgz` para o servidor e instale com `npm install /caminho/node-red-contrib-mcprotocol-1.4.0.tgz` na pasta do Node-RED, ou envie pelo editor: **Menu → Gerenciar paleta → Instalar → ícone de upload**.

### Trocando o pacote original por este fork

O nome do pacote é o mesmo do original. Se o original estiver instalado, desinstale antes (`npm uninstall node-red-contrib-mcprotocol`) ou instale por cima com um dos comandos acima. Os fluxos não precisam ser alterados.

O pacote `node-red-contrib-mcprotocol-ind` é outro pacote, com tipos de nó diferentes (`Ind MC Read`…), e pode ficar instalado ao mesmo tempo. Para migrar um fluxo dele para este, troque no JSON do fluxo `"Ind MC Read"` → `"MC Read"`, `"Ind MC Write"` → `"MC Write"` e `"Ind MC Protocol Connection"` → `"MC Protocol Connection"`.

## Configuração para FX5U (iQ-F)

No nó de conexão:

| Campo | Valor |
|---|---|
| PLC Type | Q |
| Frame | 3E |
| Protocol | TCP (ou UDP) |
| Octal Input/Output | **ligado** |
| Timeout | 1000 ms |

No GX Works3, habilite no módulo Ethernet um "SLMP Connection Module" na porta usada. O FX5U aceita **uma** conexão MC por porta: use um único nó de conexão por CLP e porta, e deixe que vários `MC Read` compartilhem esse nó.

Com o octal ligado, `X22` lê o X22 do GX Works3. Para ler muitos sinais de uma vez, prefira um bloco a partir de 0 (por exemplo `X0,64` com saída Array): a posição `k` do array é o bit de índice real `k`, ou seja, `X22` está na posição 18 (`parseInt("22", 8)`).

## Uso

- **MC Read**: envie qualquer mensagem para ler o endereço configurado (ou `msg.<campo>`, se o endereço vier da mensagem). A saída pode ser JSON (`{"X10": true, …}`) ou Array.
- **MC Write**: escreve `msg.payload` (ou o campo configurado) no endereço.
- Comandos por mensagem para qualquer nó `MC Read` / `MC Write`: `msg.connect = true`, `msg.disconnect = true` ou `msg.reinitialize = true` (ou o mesmo texto em `msg.topic`), e `msg.redirect` (ver acima).
- Tratamento de erro: `throw` (vai para o nó Catch), `msg` (a mensagem segue com `msg.error`) ou `output2` (erro numa segunda saída).

Recursos herdados do original: TCP e UDP; quadros 1E, 3E e 4E; CLPs A (só 1E), QnA, Q, L e R; modo binário (ASCII não é suportado em 3E/4E). Se o CLP suportar, UDP + 4E costuma ser o mais estável.

## Testes

Os testes rodam contra um simulador de FX5U incluído em `test/` (SLMP 3E binário, uma conexão por porta, controle por HTTP para derrubar, travar e religar cada CLP). Não precisam de Node-RED nem de CLP.

```sh
npm test
```

- `test/testar.js` (52 verificações, ~5 min): octal ligado e desligado, blocos X/Y/M/CN/D, escrita, dois nós na mesma conexão, CLP mudo, CLP desligado na partida, queda com leitura em andamento, redeploy sem conexão fantasma, `reinitialize`, 20 quedas seguidas, 90 s de leitura contínua com quedas e travamentos aleatórios e o `redirect` (troca de destino, volta ao configurado, porta inválida, queda no destino redirecionado e deploy com redirect ativo).
- `test/testar_nos.js` (26 verificações): os três nós com um Node-RED simulado: saída JSON em octal e em hexa, saída Array, endereço vindo da mensagem, tratamento de erro, `MC Write`, deploys seguidos, comandos `connect`/`disconnect`/`reinitialize` deploys parciais sem acúmulo de ouvintes e `msg.redirect` (leitura e escrita no novo destino, status, erro e volta).

Cada correção da tabela acima foi conferida desfazendo-a e vendo o teste correspondente falhar.

## Créditos

- [Steve-Mcl](https://github.com/Steve-Mcl/node-red-contrib-mcprotocol): pacote original.
- [plcpeople](https://github.com/plcpeople/mcprotocol): implementação original do mcprotocol.
- TDI Automação: correções desta versão e simulador de testes.

Licença MIT, como o original.
