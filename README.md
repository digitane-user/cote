# mellow

SNSの小規模なセルフホスト用MVPです。Web画面は `index.html` 1つ、アカウント・投稿・DMのAPIとリアルタイム通知は `server.js` が担当します。

## ローカル起動

1. Node.js 20以降をインストールします。
2. このフォルダーで `npm install` を実行します。
3. `npm start` を実行します。
4. `http://localhost:4173` を開き、アカウントを作成します。

別の人と使う場合は、同じサーバーURLを共有してください。相手もアカウントを作成し、DM画面でユーザーIDを検索します。アプリはHTTPSとWebSocketに対応したNode.jsホスティングにデプロイしてください。

## GitHubへ登録

このフォルダーはGitリポジトリとして初期化済みです。GitHubで空のリポジトリを作成し、そのURLを設定してから、次のコマンドでコードを公開します。

```powershell
git remote add origin https://github.com/<ユーザー名>/<リポジトリ名>.git
git add .
git commit -m "Initial mellow SNS app"
git push -u origin main
```

`.gitignore` により、`node_modules`、ユーザーデータベース、`.env` はGitHubへ追加されません。GitHub PagesだけではNode.js/WebSocketサーバーは実行できないため、アプリ本体はNode.js対応ホスティングにデプロイしてください。

## データと注意

- アカウント、投稿、コメント、フォロー、通知、DM、ログインセッションは `data.json` に保存されます。パスワードはscryptでハッシュ化し、セッションCookieはHttpOnlyで発行、サーバー側にはハッシュを保存します。
- `data.json` はサーバーのローカルファイルです。複数台構成や高トラフィック運用、確実なバックアップが必要な場合は、PostgreSQLなどのデータベース、レート制限、メール確認、パスワードリセット、モデレーションを追加してください。
- デプロイ先が再起動時にローカルファイルを消去する場合は、永続ディスクを設定するか、永続データベースに切り替えてください。
- HTTPSの公開URLを使い、`data.json` と環境変数を公開リポジトリへ登録しないでください。
