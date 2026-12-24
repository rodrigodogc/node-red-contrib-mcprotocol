# Changelog

## 1.3.0 (fork TDI)

- Reconexão automática ligada por padrão (o teste de `autoConnect` comparava com o texto `"undefined"` e ela nunca ligava).
- `parallelJobsNow` zerado na limpeza da conexão: uma queda com leitura em andamento não trava mais as leituras seguintes.
- `reinitialize` mantém a entrada do pool, os nós e os ouvintes; não abre uma segunda conexão.
- Deploy: o socket antigo é liberado na hora, eventos de conexões descartadas são ignorados e há no máximo uma reconexão agendada por vez.
- `Octal Input/Output` passa a valer para X e Y (FX5U / iQ-F), com validação dos dígitos 0–7 e chaves JSON em octal.
- `MC Read` / `MC Write` fecham pelo evento `close` do Node-RED, cancelam o temporizador de timeout e removem seus ouvintes da conexão.
- Removido o `console.error` por nó a cada tentativa de reconexão.
- O temporizador da fila não se acumula a cada reconexão.
- Testes automatizados com simulador de FX5U (`npm test`).

## 1.2.0 e anteriores

Ver o repositório original: https://github.com/Steve-Mcl/node-red-contrib-mcprotocol
