cask "freegpu" do
  arch arm: "arm64", intel: "x86_64"

  version "1.1.0"
  sha256 :no_check

  url "https://github.com/Anigunda/freegpu/releases/download/v#{version}/FreeGPU-v#{version}-#{arch}.dmg"
  name "FreeGPU"
  desc "Zero-tunnel Google Colab GPU terminal, OpenAI/Anthropic gateway & universal MCP server"
  homepage "https://github.com/Anigunda/freegpu"

  app "FreeGPU.app"
  binary "#{appdir}/FreeGPU.app/Contents/MacOS/FreeGPU", target: "freegpu"

  zap trash: [
    "~/.freegpu",
  ]
end
