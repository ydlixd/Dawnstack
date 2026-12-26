import React from 'react'
import ReactDOM from 'react-dom/client'
import 'highlight.js/styles/github.css'
import './styles.css'
import './dawnstack.css'
import './models-hub.css'
import './dawnstack-bridge.css'
import './group-chat.css'
import './stats-analytics.css'
import './mode-permissions.css'
import './assistant-digest.css'
import './bot-page.css'
import './chat-attachments.css'
import App from './App'
import { LoginWindow } from './components/LoginWindow'

const isLoginWindow = new URLSearchParams(window.location.search).get('login') === '1'
document.body.classList.toggle('login-mode', isLoginWindow)

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    {isLoginWindow ? <LoginWindow /> : <App />}
  </React.StrictMode>
)
