# Como publicar uma versão (npm + Node-RED Flow Library)

Este arquivo não vai para o pacote npm, porque fica fora da lista `files` do package.json.

## Uma vez só

1. Crie a conta em https://www.npmjs.com/signup e ligue a verificação em duas etapas. O npm exige 2FA para publicar.
2. No terminal: `npm login`. Depois, `npm whoami` deve mostrar o seu usuário.
3. O repositório do GitHub em `package.json` → `repository` precisa ser público. A Flow Library lê o README e os exemplos de lá e do npm.

## A cada versão

1. Atualize `version` no `package.json` e escreva a entrada no `CHANGELOG.md`.
2. Rode `npm test`. As três baterias precisam passar.
3. Confira o que vai no pacote: `npm pack --dry-run`. Devem aparecer `nodes/`, `mcprotocol/`, `simulator/`, `connection_pool.js`, `examples/`, `README.md`, `CHANGELOG.md` e `LICENSE`, e não deve aparecer `test/`.
4. Opcional, para ver a nota da Flow Library antes: `npx node-red-dev validate`. O item "node names unique" acusa os tipos `MC Read` / `MC Write` / `MC Protocol Connection`, porque são os mesmos do pacote original. Isso é de propósito (substituto direto) e não impede a publicação.
5. Faça o commit no branch da versão, junte ao `master`, crie a tag e envie ao GitHub:
   ```sh
   git checkout master
   git merge redirecionar-1.4.0
   git tag v1.4.0
   git push origin master --tags
   ```
6. Publique: `npm publish`. O npm pede o código 2FA.
7. **Só na primeira versão:** em https://flows.nodered.org/add/node, entre com o GitHub, digite `node-red-contrib-mcprotocol-rrs` e envie. A página do pacote aparece em https://flows.nodered.org/node/node-red-contrib-mcprotocol-rrs.
8. **Nas versões seguintes:** na página do pacote na Flow Library, clique em "check for update", ou espere a atualização automática.
9. O catálogo do "Manage palette" do Node-RED (catalogue.nodered.org) se atualiza sozinho e pode levar algumas horas para mostrar a versão nova.

## Se algo der errado

- Até 72 horas depois, `npm unpublish node-red-contrib-mcprotocol-rrs@X.Y.Z` remove uma versão. Esse número de versão nunca mais pode ser usado.
- Para desaconselhar uma versão sem removê-la: `npm deprecate node-red-contrib-mcprotocol-rrs@X.Y.Z "motivo"`.
- Para tirar o pacote da Flow Library, use o link "report this node" na página dele, ou peça no fórum do Node-RED.
