'use strict'
// 开了崩溃记录再交给假账号站那份入口（e2e/verify-app-1.0-login-loop.mjs 用）。平常的客户端不开这份记录：
// 里面是一段内存，可能带着密钥。这里登录的是假账号，记下来只留在本机的临时目录。
const { app, crashReporter } = require('electron')
app.setPath('crashDumps', process.env.XINGMANG_LOGIN_LOOP_DUMPS)
crashReporter.start({ uploadToServer: false, compress: false })
require('./verify-app-fixture.cjs')
