const { app } = require('electron')

app.whenReady().then(() => {
    try {
        require('@mastra/libsql')
        console.log('Loaded @mastra/libsql without errors')
    } catch (error) {
        console.error('Failed to load @mastra/libsql:', error)
    } finally {
        app.quit()
    }
})
